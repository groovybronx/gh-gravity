import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { GhRunner, GhRunnerError, runGhJson } from "../gh-runner.js";
import { appendHostnameFlag, withToolBoundary } from "../mcp-utils.js";
import { resolveRepo } from "../repo-resolver.js";

const SecurityAlertsInputSchema = z.object({
  category: z
    .enum(["all", "code_scanning", "dependabot", "secret_scanning"])
    .default("all")
    .describe(
      "Security scanner category to inspect ('all' queries Code Scanning, Dependabot, and Secret Scanning).",
    ),
  repo: z
    .string()
    .min(1)
    .optional()
    .describe("Repository in 'owner/repo' format."),
  cwd: z.string().min(1).optional().describe("Workspace directory."),
  state: z
    .enum(["open", "closed", "dismissed", "fixed"])
    .default("open")
    .describe("Alert state filter (mapped cleanly per GitHub scanner API)."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(20)
    .describe("Maximum alerts returned per scanner category."),
});

type AlertState = "open" | "closed" | "dismissed" | "fixed";
type ScannerKey = "code_scanning" | "dependabot" | "secret_scanning";

interface RawAlertRecord {
  number?: number;
  state?: string;
  html_url?: string;
  created_at?: string;
  rule?: {
    id?: string;
    severity?: string;
    security_severity_level?: string;
    description?: string;
  };
  tool?: { name?: string };
  most_recent_instance?: { location?: { path?: string; start_line?: number } };
  security_advisory?: { ghsa_id?: string; severity?: string; summary?: string };
  dependency?: {
    package?: { ecosystem?: string; name?: string };
    manifest_path?: string;
  };
  security_vulnerability?: { first_patched_version?: { identifier?: string } };
  secret_type?: string;
  secret_type_display_name?: string;
  validity?: string;
  push_protection_bypassed?: boolean;
}

interface CompactSecurityAlert {
  number: number | null;
  state: string;
  severity: string;
  title: string;
  location: string | null;
  url: string | null;
  createdAt: string | null;
}

interface ScannerCategorySpec {
  key: ScannerKey;
  pathSegment: string;
  mapState: (state: AlertState) => string;
  project: (raw: RawAlertRecord) => CompactSecurityAlert;
}

const SCANNER_SPECS: readonly ScannerCategorySpec[] = [
  {
    key: "code_scanning",
    pathSegment: "code-scanning/alerts",
    mapState: (s) => s,
    project: (raw) => {
      const loc = raw.most_recent_instance?.location;
      const location = loc?.path
        ? loc.start_line
          ? `${loc.path}:${loc.start_line}`
          : loc.path
        : null;
      return {
        number: raw.number ?? null,
        state: raw.state ?? "unknown",
        severity:
          raw.rule?.security_severity_level ?? raw.rule?.severity ?? "unknown",
        title: raw.rule?.description || raw.rule?.id || "Code scanning alert",
        location,
        url: raw.html_url ?? null,
        createdAt: raw.created_at ?? null,
      };
    },
  },
  {
    key: "dependabot",
    pathSegment: "dependabot/alerts",
    mapState: (s) => (s === "closed" ? "dismissed" : s),
    project: (raw) => {
      const pkg = raw.dependency?.package?.name;
      const patched =
        raw.security_vulnerability?.first_patched_version?.identifier;
      const titleParts = [
        raw.security_advisory?.summary ||
          raw.security_advisory?.ghsa_id ||
          "Dependabot alert",
        pkg ? `(${pkg}${patched ? ` -> fix ${patched}` : ""})` : "",
      ].filter(Boolean);
      return {
        number: raw.number ?? null,
        state: raw.state ?? "unknown",
        severity: raw.security_advisory?.severity ?? "unknown",
        title: titleParts.join(" "),
        location: raw.dependency?.manifest_path ?? null,
        url: raw.html_url ?? null,
        createdAt: raw.created_at ?? null,
      };
    },
  },
  {
    key: "secret_scanning",
    pathSegment: "secret-scanning/alerts",
    mapState: (s) => (s === "open" ? "open" : "resolved"),
    project: (raw) => ({
      number: raw.number ?? null,
      state: raw.state ?? "unknown",
      severity: raw.validity === "active" ? "critical" : "high",
      title: raw.secret_type_display_name || raw.secret_type || "Secret alert",
      location: raw.validity ? `validity:${raw.validity}` : null,
      url: raw.html_url ?? null,
      createdAt: raw.created_at ?? null,
    }),
  },
];

function isScannerDisabledOrForbidden(err: GhRunnerError): boolean {
  if (err.code === "NOT_FOUND") {
    return true;
  }
  const msg = `${err.message} ${err.stderr ?? ""}`.toLowerCase();
  return (
    msg.includes("http 403") ||
    msg.includes("not accessible") ||
    msg.includes("is disabled") ||
    msg.includes("not enabled") ||
    msg.includes("must have admin") ||
    msg.includes("resource not accessible by integration") ||
    msg.includes("advanced security")
  );
}

async function fetchScannerAlerts(
  runner: GhRunner,
  owner: string,
  name: string,
  spec: ScannerCategorySpec,
  state: AlertState,
  limit: number,
  host?: string,
  cwd?: string,
): Promise<Record<string, unknown>> {
  const mappedState = spec.mapState(state);
  const endpoint = `/repos/${owner}/${name}/${spec.pathSegment}?state=${encodeURIComponent(mappedState)}&per_page=${limit}`;
  const args = ["api", "-X", "GET", endpoint];
  appendHostnameFlag(args, host);

  try {
    const rawList = await runGhJson<RawAlertRecord[]>(runner, args, { cwd });
    const items = Array.isArray(rawList)
      ? rawList.slice(0, limit).map(spec.project)
      : [];
    const bySeverity: Record<string, number> = {};
    for (const item of items) {
      bySeverity[item.severity] = (bySeverity[item.severity] ?? 0) + 1;
    }
    return {
      status: "ok",
      count: items.length,
      bySeverity,
      alerts: items,
    };
  } catch (err) {
    if (err instanceof GhRunnerError && isScannerDisabledOrForbidden(err)) {
      return {
        status: "disabled_or_forbidden",
        count: 0,
        reason: err.message,
      };
    }
    throw err;
  }
}

/**
 * Queries Code Scanning, Dependabot, and Secret Scanning alerts in one compact payload.
 */
export async function getSecurityAlerts(
  runner: GhRunner,
  input: z.input<typeof SecurityAlertsInputSchema>,
): Promise<Record<string, unknown>> {
  const category = input.category ?? "all";
  const state = input.state ?? "open";
  const limit = input.limit ?? 20;

  const resolved = await resolveRepo(runner, {
    repo: input.repo,
    cwd: input.cwd,
  });

  const targets =
    category === "all"
      ? SCANNER_SPECS
      : SCANNER_SPECS.filter((s) => s.key === category);

  const entries = await Promise.all(
    targets.map(async (spec) => [
      spec.key,
      await fetchScannerAlerts(
        runner,
        resolved.owner,
        resolved.name,
        spec,
        state,
        limit,
        resolved.host,
        input.cwd,
      ),
    ]),
  );

  return {
    repository: resolved.nameWithOwner,
    state,
    scanners: Object.fromEntries(entries),
  };
}

export function registerSecurityTools(
  server: McpServer,
  runner: GhRunner,
): void {
  server.registerTool(
    "ghwf_security_alerts",
    {
      title: "Inspect Repository Security Alerts",
      description:
        "Summarizes Code Scanning, Dependabot, and Secret Scanning alerts in a single compact read-only response, gracefully handling scanners that are disabled on a repository.",
      inputSchema: SecurityAlertsInputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => withToolBoundary(() => getSecurityAlerts(runner, args)),
  );
}
