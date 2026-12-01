import type { McpServer } from "@modelcontextprotocol/server";
import JSZip from "jszip";
import * as z from "zod";
import { GhRunner, GhRunnerError, runGhJson } from "../gh-runner.js";
import { appendRepoFlag, stripAnsi, withToolBoundary } from "../mcp-utils.js";
import { resolveRepo } from "../repo-resolver.js";

const CiLogsInputSchema = z.object({
  mode: z
    .enum(["list_runs", "inspect_run", "fetch_failed_logs"])
    .default("list_runs")
    .describe(
      "'list_runs' lists recent workflow runs; 'inspect_run' lists jobs/failed steps; 'fetch_failed_logs' downloads the raw ZIP logs and extracts failed step tails without 64 KiB line truncation.",
    ),
  repo: z
    .string()
    .min(1)
    .optional()
    .describe("Repository in 'owner/repo' format."),
  cwd: z.string().min(1).optional().describe("Workspace directory."),
  runId: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      "Workflow run ID (required for inspect_run and fetch_failed_logs).",
    ),
  branch: z
    .string()
    .min(1)
    .optional()
    .describe("Filter runs by branch (for list_runs)."),
  status: z
    .enum([
      "queued",
      "completed",
      "in_progress",
      "requested",
      "waiting",
      "failure",
      "success",
      "cancelled",
    ])
    .optional()
    .describe("Filter runs by status or conclusion (for list_runs)."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(10)
    .describe("Max runs to list (for list_runs)."),
  jobNameFilter: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Optional substring filter for job names (for fetch_failed_logs).",
    ),
  tailLines: z
    .number()
    .int()
    .min(20)
    .max(1000)
    .default(150)
    .describe(
      "Trailing lines to return per failed log file (for fetch_failed_logs).",
    ),
});

interface WorkflowRunItem {
  databaseId: number;
  displayTitle: string;
  status: string;
  conclusion: string | null;
  workflowName: string;
  headBranch: string;
  event: string;
  createdAt: string;
  url: string;
}

interface ActionStep {
  name: string;
  status: string;
  conclusion: string | null;
  number: number;
}

interface ActionJob {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  html_url?: string;
  steps?: ActionStep[];
}

interface JobsApiPage {
  total_count?: number;
  jobs?: ActionJob[];
}

export interface ExtractedLogSegment {
  entryName: string;
  totalLines: number;
  truncatedHeadLines: number;
  maxLineLengthBytes: number;
  excerpt: string;
}

function normalizeJobToken(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function isSystemLogEntry(entryPath: string): boolean {
  return /(?:^|\/)system\.txt$/i.test(entryPath);
}

function stripTopLevelJobDecorators(entryPath: string): string {
  return entryPath.replace(/^\d+_/, "").replace(/\.txt$/i, "");
}

function flattenJobsPayload(payload: JobsApiPage | JobsApiPage[]): ActionJob[] {
  const pages = Array.isArray(payload) ? payload : [payload];
  const jobs: ActionJob[] = [];
  for (const page of pages) {
    if (Array.isArray(page.jobs)) {
      jobs.push(...page.jobs);
    }
  }
  return jobs;
}

function matchesAnyJob(
  entryPath: string,
  targetJobs: readonly ActionJob[],
  jobNameFilter?: string,
): boolean {
  const normalizedEntry = normalizeJobToken(entryPath);
  if (jobNameFilter) {
    const filterLower = jobNameFilter.toLowerCase();
    const filterToken = normalizeJobToken(jobNameFilter);
    const matchesFilter =
      entryPath.toLowerCase().includes(filterLower) ||
      (filterToken.length > 0 && normalizedEntry.includes(filterToken));
    if (!matchesFilter) {
      return false;
    }
  }
  if (targetJobs.length === 0) {
    return true;
  }
  const slashIdx = entryPath.indexOf("/");
  const topLevelToken =
    slashIdx === -1
      ? normalizeJobToken(stripTopLevelJobDecorators(entryPath))
      : "";
  const folderToken =
    slashIdx !== -1 ? normalizeJobToken(entryPath.slice(0, slashIdx)) : "";

  return targetJobs.some((job) => {
    const jobToken = normalizeJobToken(job.name);
    if (!jobToken) {
      return false;
    }
    const jobMatched =
      slashIdx === -1
        ? topLevelToken === jobToken || normalizedEntry.includes(jobToken)
        : folderToken === jobToken || normalizedEntry.includes(jobToken);
    if (!jobMatched) {
      return false;
    }
    const failedSteps = (job.steps ?? []).filter(
      (s) => s.conclusion === "failure",
    );
    // If inside a job folder with step files like "job/7_Test.txt", prefer failed step files.
    if (slashIdx !== -1 && failedSteps.length > 0) {
      const filePart = entryPath.slice(slashIdx + 1);
      return failedSteps.some((step) => {
        const stepPrefix = `${step.number}_`;
        const stepToken = normalizeJobToken(step.name);
        return (
          filePart.startsWith(stepPrefix) ||
          (stepToken.length > 0 &&
            normalizeJobToken(filePart).includes(stepToken))
        );
      });
    }
    return true;
  });
}

export async function extractFailedLogsFromZip(
  zipBuffer: Buffer,
  targetJobs: readonly ActionJob[],
  options: { jobNameFilter?: string; tailLines: number },
): Promise<ExtractedLogSegment[]> {
  const zip = await JSZip.loadAsync(zipBuffer);
  const allEntries = Object.values(zip.files)
    .filter((entry) => !entry.dir && entry.name.toLowerCase().endsWith(".txt"))
    .sort((a, b) => a.name.localeCompare(b.name));

  // Ignore */system.txt runner metadata when detecting nested step files; modern Actions ZIPs
  // often emit <job>/system.txt alongside top-level <index>_<job>.txt step logs.
  const nestedStepEntries = allEntries.filter(
    (entry) => entry.name.includes("/") && !isSystemLogEntry(entry.name),
  );
  const topLevelEntries = allEntries.filter(
    (entry) => !entry.name.includes("/"),
  );
  const systemEntries = allEntries.filter((entry) =>
    isSystemLogEntry(entry.name),
  );

  const foldersWithNestedSteps = new Set(
    nestedStepEntries.map((entry) =>
      normalizeJobToken(entry.name.slice(0, entry.name.indexOf("/"))),
    ),
  );

  let candidateEntries: typeof allEntries;
  if (nestedStepEntries.length > 0) {
    const topLevelWithoutNested = topLevelEntries.filter((entry) => {
      const jobToken = normalizeJobToken(
        stripTopLevelJobDecorators(entry.name),
      );
      return !jobToken || !foldersWithNestedSteps.has(jobToken);
    });
    candidateEntries = [...nestedStepEntries, ...topLevelWithoutNested];
  } else if (topLevelEntries.length > 0) {
    candidateEntries = topLevelEntries;
  } else {
    candidateEntries = systemEntries;
  }

  let matched = candidateEntries.filter((entry) =>
    matchesAnyJob(entry.name, targetJobs, options.jobNameFilter),
  );
  if (matched.length === 0 && !options.jobNameFilter) {
    // Fallback to all candidate entries if job/step names were heavily sanitized by GitHub.
    matched = candidateEntries;
  }

  const segments: ExtractedLogSegment[] = [];
  for (const entry of matched) {
    const rawText = await entry.async("string");
    const cleaned = stripAnsi(rawText);
    const lines = cleaned.split(/\r?\n/);
    while (lines.length > 0 && lines[lines.length - 1] === "") {
      lines.pop();
    }

    let maxLineLengthBytes = 0;
    for (const line of lines) {
      const len = Buffer.byteLength(line, "utf8");
      if (len > maxLineLengthBytes) {
        maxLineLengthBytes = len;
      }
    }

    const totalLines = lines.length;
    const startIdx = Math.max(0, totalLines - options.tailLines);
    const tail = lines.slice(startIdx);

    segments.push({
      entryName: entry.name,
      totalLines,
      truncatedHeadLines: startIdx,
      maxLineLengthBytes,
      excerpt: tail.join("\n"),
    });
  }

  return segments;
}

async function fetchRunJobs(
  runner: GhRunner,
  owner: string,
  name: string,
  runId: number,
  cwd?: string,
): Promise<ActionJob[]> {
  const payload = await runGhJson<JobsApiPage | JobsApiPage[]>(
    runner,
    [
      "api",
      `/repos/${owner}/${name}/actions/runs/${runId}/jobs`,
      "--paginate",
      "--slurp",
    ],
    { cwd },
  );
  return flattenJobsPayload(payload);
}

export async function runCiLogs(
  runner: GhRunner,
  input: z.infer<typeof CiLogsInputSchema>,
): Promise<Record<string, unknown>> {
  if (input.mode === "list_runs") {
    const args = [
      "run",
      "list",
      "--limit",
      String(input.limit),
      "--json",
      "databaseId,displayTitle,status,conclusion,workflowName,headBranch,event,createdAt,url",
    ];
    appendRepoFlag(args, input.repo);
    if (input.branch) {
      args.push("--branch", input.branch);
    }
    if (input.status) {
      args.push("--status", input.status);
    }

    const runs = await runGhJson<WorkflowRunItem[]>(runner, args, {
      cwd: input.cwd,
    });
    return {
      mode: "list_runs",
      count: runs.length,
      runs,
    };
  }

  if (!input.runId) {
    throw new GhRunnerError(
      "VALIDATION_ERROR",
      `'runId' is required for mode='${input.mode}'.`,
      "Call ghwf_ci_logs with mode='list_runs' first to find the run's databaseId.",
    );
  }

  const resolved = await resolveRepo(runner, {
    repo: input.repo,
    cwd: input.cwd,
  });
  const jobs = await fetchRunJobs(
    runner,
    resolved.owner,
    resolved.name,
    input.runId,
    input.cwd,
  );
  const failedJobs = jobs.filter(
    (job) => job.conclusion === "failure" || job.conclusion === "timed_out",
  );

  if (input.mode === "inspect_run") {
    return {
      mode: "inspect_run",
      repository: resolved.nameWithOwner,
      runId: input.runId,
      totalJobs: jobs.length,
      failedJobsCount: failedJobs.length,
      jobs: jobs.map((job) => ({
        id: job.id,
        name: job.name,
        status: job.status,
        conclusion: job.conclusion,
        url: job.html_url,
        failedSteps: (job.steps ?? [])
          .filter((s) => s.conclusion === "failure")
          .map((s) => ({
            number: s.number,
            name: s.name,
            conclusion: s.conclusion,
          })),
      })),
    };
  }

  if (jobs.length === 0) {
    throw new GhRunnerError(
      "NOT_FOUND",
      `Workflow run ${input.runId} in ${resolved.nameWithOwner} has 0 Actions jobs (for example, a dynamic Code Scanning check or a run with no runner jobs).`,
      "Pick a standard workflow run with runner jobs using mode='list_runs' and mode='inspect_run'.",
    );
  }

  let zipRes;
  try {
    zipRes = await runner.runGhBuffer(
      [
        "api",
        `/repos/${resolved.owner}/${resolved.name}/actions/runs/${input.runId}/logs`,
      ],
      { cwd: input.cwd },
    );
  } catch (err) {
    if (err instanceof GhRunnerError && err.code === "NOT_FOUND") {
      throw new GhRunnerError(
        "NOT_FOUND",
        `No log archive is available for run ${input.runId} in ${resolved.nameWithOwner} (logs may have expired or the run produced no archive).`,
        "Check run retention or inspect job steps via mode='inspect_run'.",
        { exitCode: err.exitCode, stderr: err.stderr },
      );
    }
    throw err;
  }

  const targetJobs = failedJobs.length > 0 ? failedJobs : jobs;
  const segments = await extractFailedLogsFromZip(zipRes.stdout, targetJobs, {
    jobNameFilter: input.jobNameFilter,
    tailLines: input.tailLines,
  });

  return {
    mode: "fetch_failed_logs",
    repository: resolved.nameWithOwner,
    runId: input.runId,
    extractionMethod: "raw_zip_api_bypassing_64kib_scanner",
    failedJobs: failedJobs.map((j) => ({
      name: j.name,
      conclusion: j.conclusion,
      failedSteps: (j.steps ?? [])
        .filter((s) => s.conclusion === "failure")
        .map((s) => `${s.number}: ${s.name}`),
    })),
    logSegmentsCount: segments.length,
    logSegments: segments,
  };
}

export function registerCiTools(server: McpServer, runner: GhRunner): void {
  server.registerTool(
    "ghwf_ci_logs",
    {
      title: "Inspect GitHub Actions Runs & Truncation-Free Failed Logs",
      description:
        "Lists CI workflow runs, inspects failed jobs/steps, and extracts failed step logs from raw ZIP archives via gh api (bypassing gh run view --log-failed's 64 KiB silent truncation bug).",
      inputSchema: CiLogsInputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => withToolBoundary(() => runCiLogs(runner, args)),
  );
}
