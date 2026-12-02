import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { GhRunner, GhRunnerError, runGhJson } from "../gh-runner.js";
import { sliceUtf8Safe, withToolBoundary } from "../mcp-utils.js";

const ApiReadonlyInputSchema = z.object({
  kind: z
    .enum(["rest", "graphql"])
    .describe(
      "'rest' runs a GET request via gh api; 'graphql' runs a read-only GraphQL query.",
    ),
  endpoint: z
    .string()
    .min(1)
    .optional()
    .describe(
      "REST endpoint path (e.g. '/repos/owner/repo/releases'). Required for kind='rest'.",
    ),
  query: z
    .string()
    .min(1)
    .optional()
    .describe(
      "GraphQL query string (mutations rejected). Required for kind='graphql'.",
    ),
  variables: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
    .optional()
    .describe("Variables for GraphQL query."),
  cwd: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Workspace directory (allows {owner}/{repo} placeholders in REST endpoints).",
    ),
  paginate: z
    .boolean()
    .default(false)
    .describe("Enable gh api --paginate --slurp for REST list endpoints."),
  maxBytes: z
    .number()
    .int()
    .min(1024)
    .max(131072)
    .default(32768)
    .describe("Maximum UTF-8 bytes returned in response."),
});

export function stripGraphQlStringsAndComments(query: string): string {
  let out = "";
  let i = 0;
  const len = query.length;

  while (i < len) {
    const ch = query[i]!;

    if (ch === "#") {
      out += " ";
      i += 1;
      while (i < len && query[i] !== "\n" && query[i] !== "\r") {
        i += 1;
      }
      continue;
    }

    if (ch === '"' && query[i + 1] === '"' && query[i + 2] === '"') {
      out += " ";
      i += 3;
      while (i < len) {
        if (
          query[i] === "\\" &&
          query[i + 1] === '"' &&
          query[i + 2] === '"' &&
          query[i + 3] === '"'
        ) {
          i += 4;
          continue;
        }
        if (query[i] === '"' && query[i + 1] === '"' && query[i + 2] === '"') {
          i += 3;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (ch === '"') {
      out += " ";
      i += 1;
      while (i < len) {
        const c = query[i]!;
        if (c === "\\") {
          if (i + 1 < len && query[i + 1] !== "\n" && query[i + 1] !== "\r") {
            i += 2;
          } else {
            i += 1;
          }
          continue;
        }
        if (c === '"') {
          i += 1;
          break;
        }
        if (c === "\n" || c === "\r") {
          break;
        }
        i += 1;
      }
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

export function assertReadOnlyGraphQl(query: string): void {
  // Strip block strings, single-line strings, and # comments in a linear O(n) pass
  // without backtracking regexes (preventing ReDoS on unterminated `"""\a\a...` inputs).
  const stripped = stripGraphQlStringsAndComments(query);

  let braceDepth = 0;
  let parenDepth = 0;
  for (let i = 0; i < stripped.length; i += 1) {
    const ch = stripped[i]!;
    if (ch === "{") {
      braceDepth += 1;
      continue;
    }
    if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      continue;
    }
    if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      continue;
    }
    if (braceDepth === 0 && parenDepth === 0 && /[A-Za-z_]/.test(ch)) {
      let end = i + 1;
      while (end < stripped.length && /[A-Za-z0-9_]/.test(stripped[end]!)) {
        end += 1;
      }
      const word = stripped.slice(i, end).toLowerCase();
      if (word === "mutation" || word === "subscription") {
        throw new GhRunnerError(
          "READ_ONLY_BLOCKED",
          "GraphQL mutations and subscriptions are blocked in ghwf_api_readonly.",
          "Use ghwf_pr_review_action or ghwf_pr_write for supported mutations.",
        );
      }
      i = end - 1;
    }
  }
}

const GRAPHQL_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function validateRestEndpoint(endpoint: string): string {
  const trimmed = endpoint.trim();
  if (!trimmed) {
    throw new GhRunnerError(
      "VALIDATION_ERROR",
      "REST endpoint must not be empty.",
      "Provide a relative GitHub API path such as '/repos/{owner}/{repo}/releases'.",
    );
  }
  if (/^https?:\/\//i.test(trimmed)) {
    throw new GhRunnerError(
      "VALIDATION_ERROR",
      "Absolute URLs are not allowed in ghwf_api_readonly; use relative API paths such as '/repos/{owner}/{repo}/releases'.",
      "Pass a relative GitHub API path.",
    );
  }
  if (trimmed.startsWith("-")) {
    throw new GhRunnerError(
      "VALIDATION_ERROR",
      "REST endpoint must not start with '-'.",
      "Pass a relative GitHub API path starting with '/'.",
    );
  }
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) {
    throw new GhRunnerError(
      "VALIDATION_ERROR",
      "REST endpoint must be a root-relative GitHub API path starting with a single '/'.",
      "Pass a relative GitHub API path such as '/repos/{owner}/{repo}/releases'.",
    );
  }
  if (/[\x00-\x1f\x7f\s]/.test(trimmed)) {
    throw new GhRunnerError(
      "VALIDATION_ERROR",
      "REST endpoint must not contain whitespace or control characters.",
      "Pass a clean GitHub API endpoint path.",
    );
  }
  if (/(?:\.\.|%2e\.|\.%2e|%2e%2e)/i.test(trimmed)) {
    throw new GhRunnerError(
      "VALIDATION_ERROR",
      "Path traversal ('..') is not allowed in REST endpoints.",
      "Pass a clean GitHub API endpoint path.",
    );
  }
  return trimmed;
}

export async function runReadonlyApi(
  runner: GhRunner,
  input: z.infer<typeof ApiReadonlyInputSchema>,
): Promise<Record<string, unknown>> {
  if (input.kind === "rest") {
    if (!input.endpoint) {
      throw new GhRunnerError(
        "VALIDATION_ERROR",
        "'endpoint' is required when kind='rest'.",
        "Provide a relative REST endpoint like '/repos/{owner}/{repo}/releases'.",
      );
    }
    const cleanEndpoint = validateRestEndpoint(input.endpoint);
    const args = ["api", "-X", "GET", cleanEndpoint];
    if (input.paginate) {
      args.push("--paginate", "--slurp");
    }

    const res = await runner.runGhText(args, { cwd: input.cwd });
    const raw = res.stdout;
    const buf = Buffer.from(raw, "utf8");
    const truncated = buf.byteLength > input.maxBytes;
    const sliced = truncated ? sliceUtf8Safe(buf, input.maxBytes) : raw;

    return {
      kind: "rest",
      endpoint: cleanEndpoint,
      truncated,
      totalBytes: buf.byteLength,
      ...(truncated
        ? { body: null, preview: sliced }
        : { body: safeJsonOrString(sliced) }),
    };
  }

  if (!input.query) {
    throw new GhRunnerError(
      "VALIDATION_ERROR",
      "'query' is required when kind='graphql'.",
      "Provide a read-only GraphQL query.",
    );
  }
  assertReadOnlyGraphQl(input.query);

  const args = ["api", "graphql", "-f", `query=${input.query}`];
  for (const [key, value] of Object.entries(input.variables ?? {})) {
    if (!GRAPHQL_VAR_NAME_RE.test(key) || key === "query") {
      throw new GhRunnerError(
        "VALIDATION_ERROR",
        `Invalid GraphQL variable name '${key}'.`,
        "Use valid GraphQL identifier names (letters, digits, underscores, not 'query').",
      );
    }
    if (typeof value === "string") {
      args.push("-f", `${key}=${value}`);
    } else {
      args.push("-F", `${key}=${String(value)}`);
    }
  }

  const data = await runGhJson<unknown>(runner, args, { cwd: input.cwd });
  const serialized = JSON.stringify(data, null, 2);
  const buf = Buffer.from(serialized, "utf8");
  const truncated = buf.byteLength > input.maxBytes;

  return {
    kind: "graphql",
    truncated,
    totalBytes: buf.byteLength,
    ...(truncated
      ? {
          data: null,
          preview: sliceUtf8Safe(buf, input.maxBytes),
        }
      : { data }),
  };
}

function safeJsonOrString(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

export function registerApiTools(server: McpServer, runner: GhRunner): void {
  server.registerTool(
    "ghwf_api_readonly",
    {
      title: "Read-Only GitHub API Escape Hatch",
      description:
        "Executes bounded read-only GitHub REST (GET) or GraphQL queries (mutations strictly blocked) for edge cases not covered by the primary ghwf_* tools.",
      inputSchema: ApiReadonlyInputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => withToolBoundary(() => runReadonlyApi(runner, args)),
  );
}
