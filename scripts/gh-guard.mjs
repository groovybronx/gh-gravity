import { readFileSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const VALID_SECURITY_LEVELS = new Set([
  "read_only",
  "force_ask",
  "ask",
  "allow",
]);
const MCP_WRITE_TOOLS = new Set([
  "ghwf_pr_write",
  "ghwf_pr_review_action",
  "ghwf_issue_write",
  "ghwf_ci_action",
]);
const DEFAULT_MCP_CONFIG_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../mcp_config.json",
);

/**
 * Resolves the active GHWF_SECURITY_LEVEL from environment variables or mcp_config.json.
 * Invalid values fail safe to 'read_only'; default when unset is 'force_ask'.
 */
export function resolveSecurityLevel(
  env = process.env,
  configPath = DEFAULT_MCP_CONFIG_PATH,
) {
  const legacyEnv = env.GHWF_READ_ONLY?.trim().toLowerCase();
  if (legacyEnv === "true") {
    return "read_only";
  }

  const rawEnv = env.GHWF_SECURITY_LEVEL?.trim().toLowerCase();
  if (rawEnv) {
    return VALID_SECURITY_LEVELS.has(rawEnv) ? rawEnv : "read_only";
  }

  if (legacyEnv === "false") {
    return "ask";
  }

  try {
    const parsed = JSON.parse(readFileSync(configPath, "utf8"));
    const cfgEnv = parsed?.mcpServers?.["gh-gravity"]?.env;
    const legacyCfg = cfgEnv?.GHWF_READ_ONLY?.trim?.().toLowerCase();
    if (legacyCfg === "true") {
      return "read_only";
    }
    const rawCfg = cfgEnv?.GHWF_SECURITY_LEVEL?.trim?.().toLowerCase();
    if (rawCfg) {
      return VALID_SECURITY_LEVELS.has(rawCfg) ? rawCfg : "read_only";
    }
    if (legacyCfg === "false") {
      return "ask";
    }
  } catch {
    // Missing or unreadable mcp_config.json falls through to default 'force_ask'.
  }

  return "force_ask";
}

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=.*$/;
const WRAPPER_VALUE_FLAGS = new Map([
  ["env", new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"])],
  [
    "sudo",
    new Set([
      "-u",
      "--user",
      "-g",
      "--group",
      "-C",
      "--close-from",
      "-h",
      "--host",
      "-p",
      "--prompt",
      "-r",
      "--role",
      "-t",
      "--type",
      "-U",
      "--other-user",
    ]),
  ],
  ["nice", new Set(["-n", "--adjustment"])],
  ["timeout", new Set(["-k", "--kill-after", "-s", "--signal"])],
  [
    "xargs",
    new Set([
      "-a",
      "--arg-file",
      "-d",
      "--delimiter",
      "-E",
      "-I",
      "-L",
      "-n",
      "--max-args",
      "-P",
      "--max-procs",
      "-s",
      "--max-chars",
    ]),
  ],
]);
const WRAPPER_COMMANDS = new Set([
  "env",
  "command",
  "nohup",
  "time",
  "sudo",
  "nice",
  "timeout",
  "xargs",
  "exec",
  "eval",
]);
const SHELL_COMMANDS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);

// Flags in `gh` that consume the following token as their argument value when not using `=`.
const GH_VALUE_FLAGS = new Set([
  "-R",
  "--repo",
  "--hostname",
  "-X",
  "--method",
  "-H",
  "--header",
  "-f",
  "--field",
  "-F",
  "--raw-field",
  "--input",
  "-q",
  "--jq",
  "-t",
  "--template",
  "-b",
  "--body",
  "--body-file",
  "-T",
  "--title",
  "-B",
  "--base",
  "--head",
  "-l",
  "--label",
  "-a",
  "--assignee",
  "-r",
  "--reviewer",
  "-j",
  "--json",
  "-s",
  "--state",
  "-L",
  "--limit",
  "-c",
  "--comment",
  "--ref",
]);

/**
 * Tokenizes a shell command line into segments split by unquoted command separators
 * (`;`, `&&`, `||`, `&`, `|`, `\n`), preserving quoted strings safely.
 */
export function splitShellSegments(commandLine) {
  const segments = [];
  let current = [];
  let token = "";
  let quote = null;
  let escaped = false;

  const pushToken = () => {
    if (token.length > 0) {
      current.push(token);
      token = "";
    }
  };

  const pushSegment = () => {
    pushToken();
    if (current.length > 0) {
      segments.push(current);
      current = [];
    }
  };

  for (let i = 0; i < commandLine.length; i += 1) {
    const ch = commandLine[i];
    const next = commandLine[i + 1];

    if (escaped) {
      token += ch;
      escaped = false;
      continue;
    }

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        token += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        quote = null;
      } else {
        token += ch;
      }
      continue;
    }

    if (ch === "\\") {
      escaped = true;
      continue;
    }

    if (quote === null && (ch === "'" || ch === '"')) {
      quote = ch;
      continue;
    }

    if (ch === ";" || ch === "\n" || ch === "(" || ch === ")") {
      pushSegment();
      continue;
    }

    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
      pushSegment();
      i += 1;
      continue;
    }

    if (ch === "&" || ch === "|") {
      pushSegment();
      continue;
    }

    if (/\s/.test(ch)) {
      pushToken();
      continue;
    }

    token += ch;
  }

  pushSegment();
  return segments;
}

function unwrapCommandSegment(segment) {
  let idx = 0;
  while (idx < segment.length) {
    const tok = segment[idx];
    if (tok === "{" || tok === "}" || ENV_ASSIGNMENT_RE.test(tok)) {
      idx += 1;
      continue;
    }
    const base = tok.split("/").pop();
    if (!WRAPPER_COMMANDS.has(base)) {
      break;
    }
    idx += 1;
    const valueFlags = WRAPPER_VALUE_FLAGS.get(base);
    while (idx < segment.length) {
      const arg = segment[idx];
      if (arg === "--") {
        idx += 1;
        break;
      }
      if (arg.startsWith("-")) {
        idx += 1;
        if (
          valueFlags?.has(arg) &&
          !arg.includes("=") &&
          idx < segment.length
        ) {
          idx += 1;
        }
        continue;
      }
      // `timeout` takes a positional duration (e.g. `10` or `5s`) before the command.
      if (base === "timeout" && /^\d+(?:\.\d+)?[smhd]?$/.test(arg)) {
        idx += 1;
        continue;
      }
      break;
    }
  }

  return segment.slice(idx);
}

function extractInlineShellScripts(segment) {
  const scripts = [];

  // Handle `env -S "..."` / `env --split-string="..."` and `eval "..."`
  for (let i = 0; i < segment.length; i += 1) {
    const tok = segment[i];
    const base = tok.split("/").pop();
    if (base === "env") {
      for (let j = i + 1; j < segment.length; j += 1) {
        const arg = segment[j];
        if (arg === "--") break;
        if ((arg === "-S" || arg === "--split-string") && segment[j + 1]) {
          scripts.push(segment[j + 1]);
          break;
        }
        if (arg.startsWith("--split-string=")) {
          scripts.push(arg.slice("--split-string=".length));
          break;
        }
      }
    } else if (base === "eval" && segment.length > i + 1) {
      scripts.push(segment.slice(i + 1).join(" "));
      break;
    }
  }

  const unwrapped = unwrapCommandSegment(segment);
  if (unwrapped.length === 0) {
    return scripts;
  }

  const base = unwrapped[0].split("/").pop();
  if (!SHELL_COMMANDS.has(base)) {
    return scripts;
  }
  for (let i = 1; i < unwrapped.length; i += 1) {
    const arg = unwrapped[i];
    if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg)) {
      const next = unwrapped[i + 1];
      const script = next === "--" ? unwrapped[i + 2] : next;
      if (script) {
        scripts.push(script);
      }
      break;
    }
  }
  return scripts;
}

function extractGhSubtokens(segment) {
  const unwrapped = unwrapCommandSegment(segment);
  const binary = unwrapped[0];
  if (!binary) {
    return null;
  }
  const baseName = binary.split("/").pop();
  if (baseName !== "gh") {
    return null;
  }
  return unwrapped.slice(1);
}

function extractGhPositional(ghArgs) {
  const positional = [];
  let endOfFlags = false;

  for (let i = 0; i < ghArgs.length; i += 1) {
    const arg = ghArgs[i];
    if (endOfFlags) {
      positional.push(arg);
      continue;
    }
    if (arg === "--") {
      endOfFlags = true;
      continue;
    }
    if (arg.startsWith("-")) {
      if (!arg.includes("=") && GH_VALUE_FLAGS.has(arg)) {
        i += 1;
      }
      continue;
    }
    positional.push(arg);
  }

  return positional;
}

const DESTRUCTIVE_PAIRS = new Set([
  "repo delete",
  "release delete",
  "secret delete",
  "variable delete",
  "ssh-key delete",
  "gpg-key delete",
  "issue delete",
  "auth logout",
  "auth token",
]);

const WRITE_PAIRS = new Set([
  "pr create",
  "pr merge",
  "pr close",
  "pr reopen",
  "pr edit",
  "pr ready",
  "pr review",
  "pr comment",
  "issue create",
  "issue close",
  "issue reopen",
  "issue edit",
  "issue comment",
  "release create",
  "release edit",
  "repo create",
  "repo edit",
  "repo fork",
  "run rerun",
  "run cancel",
  "workflow run",
  "workflow enable",
  "workflow disable",
]);

/**
 * Extracts nested command substitutions (`$(...)` and backticks) outside single quotes.
 */
export function extractSubshellCommands(commandLine) {
  const nested = [];
  let quote = null;
  let escaped = false;

  for (let i = 0; i < commandLine.length; i += 1) {
    const ch = commandLine[i];
    const next = commandLine[i + 1];

    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === '"' && quote === '"') {
      quote = null;
      continue;
    }
    if (quote === null && (ch === "'" || ch === '"')) {
      quote = ch;
      continue;
    }

    if (ch === "$" && next === "(") {
      let depth = 1;
      let innerQuote = null;
      let innerEscaped = false;
      let j = i + 2;
      while (j < commandLine.length && depth > 0) {
        const c = commandLine[j];
        if (innerEscaped) {
          innerEscaped = false;
        } else if (innerQuote === "'") {
          if (c === "'") innerQuote = null;
        } else if (c === "\\") {
          innerEscaped = true;
        } else if (c === "'" || c === '"') {
          innerQuote = innerQuote === c ? null : c;
        } else if (!innerQuote) {
          if (c === "(") depth += 1;
          else if (c === ")") depth -= 1;
        }
        j += 1;
      }
      if (depth === 0) {
        const body = commandLine.slice(i + 2, j - 1);
        nested.push(body, ...extractSubshellCommands(body));
        i = j - 1;
      }
      continue;
    }

    if (ch === "`") {
      let j = i + 1;
      let innerEscaped = false;
      while (j < commandLine.length) {
        const c = commandLine[j];
        if (innerEscaped) {
          innerEscaped = false;
        } else if (c === "\\") {
          innerEscaped = true;
        } else if (c === "`") {
          break;
        }
        j += 1;
      }
      if (j < commandLine.length) {
        const body = commandLine.slice(i + 1, j);
        nested.push(body, ...extractSubshellCommands(body));
        i = j;
      }
    }
  }

  return nested;
}

function stripGraphQlStringsAndComments(query) {
  let out = "";
  let i = 0;
  const len = query.length;

  while (i < len) {
    const ch = query[i];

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
        const c = query[i];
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

function containsTopLevelGraphQlMutation(query) {
  const stripped = stripGraphQlStringsAndComments(query);
  let braceDepth = 0;
  let parenDepth = 0;

  for (let i = 0; i < stripped.length; i += 1) {
    const ch = stripped[i];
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
      while (end < stripped.length && /[A-Za-z0-9_]/.test(stripped[end])) {
        end += 1;
      }
      const word = stripped.slice(i, end).toLowerCase();
      if (word === "mutation" || word === "subscription") {
        return true;
      }
      i = end - 1;
    }
  }

  return false;
}

function hasGraphQlMutation(ghArgs) {
  if (ghArgs.some((arg) => arg === "--input" || arg.startsWith("--input="))) {
    return true;
  }
  for (let i = 0; i < ghArgs.length; i += 1) {
    const arg = ghArgs[i];
    let queryVal = "";
    if (
      (arg === "-f" ||
        arg === "-F" ||
        arg === "--field" ||
        arg === "--raw-field") &&
      ghArgs[i + 1]?.startsWith("query=")
    ) {
      queryVal = ghArgs[i + 1].slice("query=".length);
    } else if (
      arg.startsWith("--field=query=") ||
      arg.startsWith("--raw-field=query=")
    ) {
      queryVal = arg.slice(arg.indexOf("query=") + "query=".length);
    }
    if (queryVal && containsTopLevelGraphQlMutation(queryVal)) {
      return true;
    }
  }
  return false;
}

/**
 * Evaluates a `run_command` CommandLine and returns a PreToolUse hook decision.
 * Acts as a defense-in-depth guardrail; the primary enforcement boundary lives in
 * the MCP server (`GHWF_SECURITY_LEVEL` + `spawn(..., { shell: false })`).
 */
export function evaluateRunCommand(commandLine, securityLevel = "ask") {
  if (typeof commandLine !== "string" || commandLine.trim().length === 0) {
    return { decision: "allow" };
  }

  const allCommands = [commandLine, ...extractSubshellCommands(commandLine)];
  const segments = [];
  for (let i = 0; i < allCommands.length; i += 1) {
    const parsedSegments = splitShellSegments(allCommands[i]);
    for (const seg of parsedSegments) {
      segments.push(seg);
      for (const inlineScript of extractInlineShellScripts(seg)) {
        allCommands.push(
          inlineScript,
          ...extractSubshellCommands(inlineScript),
        );
      }
    }
  }
  let askReason = null;

  for (const segment of segments) {
    const ghArgs = extractGhSubtokens(segment);
    if (!ghArgs) {
      continue;
    }

    const positional = extractGhPositional(ghArgs);
    const primary = positional[0] ?? "";
    const secondary = positional[1] ?? "";
    const pair = `${primary} ${secondary}`.trim();

    if (DESTRUCTIVE_PAIRS.has(pair)) {
      return {
        decision: "deny",
        reason: `Blocked '${`gh ${pair}`}' for safety (destructive action or token exposure). Run it manually in your own terminal if needed.`,
      };
    }

    if (
      pair === "run view" &&
      ghArgs.some((arg) => arg === "--log" || arg === "--log-failed")
    ) {
      return {
        decision: "deny",
        reason:
          "Blocked raw 'gh run view --log/--log-failed' due to Go's 64 KiB silent line-truncation bug and potential hangs. Use the ghwf_ci_logs MCP tool (mode='fetch_failed_logs') instead.",
      };
    }

    if (primary === "api") {
      const methodIdx = ghArgs.findIndex(
        (arg) => arg === "-X" || arg === "--method",
      );
      const explicitMethod =
        methodIdx !== -1 ? (ghArgs[methodIdx + 1] ?? "").toUpperCase() : "";
      const inlineMethod = ghArgs
        .find((arg) => arg.startsWith("--method=") || arg.startsWith("-X"))
        ?.replace(/^(--method=|-X)/, "")
        .toUpperCase();
      const method = explicitMethod || inlineMethod;

      if (method && method !== "GET") {
        askReason = `Raw 'gh api -X ${method}' mutation detected. Prefer ghwf_pr_review_action or ghwf_pr_write when applicable, or confirm this mutation.`;
      } else if (secondary === "graphql" && hasGraphQlMutation(ghArgs)) {
        askReason =
          "Raw 'gh api graphql' mutation or subscription detected. Prefer ghwf_pr_review_action / ghwf_pr_write, or confirm before mutating GitHub state.";
      } else if (
        !method &&
        secondary !== "graphql" &&
        ghArgs.some(
          (arg) =>
            arg === "-f" ||
            arg === "-F" ||
            arg === "--field" ||
            arg === "--raw-field" ||
            arg === "--input" ||
            arg.startsWith("--input="),
        )
      ) {
        askReason =
          "Raw 'gh api' call with field/input parameters defaults to POST in gh CLI. Confirm before mutating GitHub state, or use ghwf_api_readonly for GET requests.";
      }
      continue;
    }

    if (WRITE_PAIRS.has(pair)) {
      askReason = `Raw 'gh ${pair}' mutation detected outside ghwf_* MCP tools. Prefer ghwf_pr_write / ghwf_pr_review_action, or confirm before executing.`;
      continue;
    }

    if (
      pair === "auth login" ||
      ghArgs.some((arg) => arg === "--web" || arg === "-w")
    ) {
      askReason =
        "Interactive or browser-opening gh CLI command detected. Confirm before launching an interactive flow.";
    }
  }

  if (askReason) {
    if (securityLevel === "read_only") {
      return {
        decision: "deny",
        reason: `${askReason} (Blocked because GHWF_SECURITY_LEVEL is 'read_only'.)`,
      };
    }
    return {
      decision: securityLevel === "force_ask" ? "force_ask" : "ask",
      reason: askReason,
    };
  }

  return { decision: "allow" };
}

/**
 * Evaluates an MCP write tool invocation against the active GHWF_SECURITY_LEVEL.
 */
export function evaluateMcpWriteTool(toolName, args, securityLevel) {
  let targetTool = toolName;
  if (toolName === "call_mcp_tool" || toolName === "mcp_tool") {
    const serverName = args?.ServerName ?? args?.serverName;
    if (
      typeof serverName === "string" &&
      serverName !== "gh-gravity" &&
      !serverName.endsWith("_gh-gravity")
    ) {
      return { decision: "allow" };
    }
    targetTool = args?.ToolName ?? args?.toolName ?? args?.name ?? "";
  }

  const matchedWriteTool = MCP_WRITE_TOOLS.has(targetTool)
    ? targetTool
    : [...MCP_WRITE_TOOLS].find((t) => targetTool.endsWith(`_${t}`));
  if (!matchedWriteTool) {
    return { decision: "allow" };
  }
  targetTool = matchedWriteTool;

  const innerArgs =
    toolName === "call_mcp_tool" || toolName === "mcp_tool"
      ? (args?.Arguments ?? args?.arguments ?? args)
      : args;
  const action =
    typeof innerArgs?.action === "string" && innerArgs.action.trim()
      ? innerArgs.action.trim()
      : "write";
  const targetRepo =
    typeof innerArgs?.repo === "string" && innerArgs.repo.trim()
      ? ` on ${innerArgs.repo.trim()}`
      : "";

  if (securityLevel === "read_only") {
    return {
      decision: "deny",
      reason: `Blocked '${targetTool}' (${action}${targetRepo}) because GHWF_SECURITY_LEVEL is set to 'read_only'.`,
    };
  }

  if (securityLevel === "force_ask") {
    return {
      decision: "force_ask",
      reason: `Confirm GitHub write operation '${targetTool}' (${action}${targetRepo}).`,
    };
  }

  if (securityLevel === "ask") {
    return {
      decision: "ask",
      reason: `Confirm GitHub write operation '${targetTool}' (${action}${targetRepo}).`,
    };
  }

  return { decision: "allow" };
}

/**
 * Evaluates any PreToolUse hook payload (`run_command` or MCP write tools).
 */
export function evaluatePreToolUse(
  payload,
  securityLevel = resolveSecurityLevel(),
) {
  const toolName = payload?.toolCall?.name;
  const args = payload?.toolCall?.args;

  if (toolName === "run_command") {
    return evaluateRunCommand(args?.CommandLine, securityLevel);
  }

  if (typeof toolName === "string") {
    return evaluateMcpWriteTool(toolName, args, securityLevel);
  }

  return { decision: "allow" };
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  const raw = await readStdin();
  if (!raw.trim()) {
    process.stdout.write(JSON.stringify({ decision: "allow" }));
    return;
  }

  const payload = JSON.parse(raw);
  const result = evaluatePreToolUse(payload);
  process.stdout.write(JSON.stringify(result));
}

function resolveRealPath(targetPath) {
  try {
    return realpathSync(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  resolveRealPath(fileURLToPath(import.meta.url)) ===
    resolveRealPath(process.argv[1]);
if (isEntrypoint) {
  main().catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stdout.write(
      JSON.stringify({
        decision: "ask",
        reason: `gh-command-guard encountered a parse error (${message}); please verify the command manually.`,
      }),
    );
  });
}
