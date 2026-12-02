import type { McpServer } from "@modelcontextprotocol/server";
import JSZip from "jszip";
import * as z from "zod";
import {
  assertWriteAllowed,
  GhRunner,
  GhRunnerError,
  runGhJson,
} from "../gh-runner.js";
import {
  appendHostnameFlag,
  appendRepoFlag,
  assertSafeCliArg,
  stripAnsi,
  withToolBoundary,
} from "../mcp-utils.js";
import { resolveRepo } from "../repo-resolver.js";

const CiLogsInputSchema = z.object({
  mode: z
    .enum(["list_workflows", "list_runs", "inspect_run", "fetch_failed_logs"])
    .default("list_runs")
    .describe(
      "'list_workflows' lists repository workflows; 'list_runs' lists recent runs; 'inspect_run' lists jobs/failed steps; 'fetch_failed_logs' extracts raw ZIP logs without 64 KiB line truncation.",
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
    .describe("Max items to list (for list_runs and list_workflows)."),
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
  focusErrors: z
    .boolean()
    .default(false)
    .describe(
      "Extract compact context windows around failure/error markers plus trailing summary lines so large logs stay under inline size limits.",
    ),
});

const CiActionInputSchema = z.object({
  action: z.enum([
    "rerun_failed",
    "rerun_job",
    "cancel_run",
    "dispatch_workflow",
  ]),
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
      "Workflow run ID (required for rerun_failed, rerun_job, and cancel_run).",
    ),
  jobId: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Database job ID from inspect_run (required for rerun_job)."),
  debug: z
    .boolean()
    .optional()
    .describe(
      "Enable debug logging when rerunning (for rerun_failed/rerun_job).",
    ),
  workflow: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Workflow ID, file name (e.g. 'ci.yml'), or name (required for dispatch_workflow).",
    ),
  ref: z
    .string()
    .min(1)
    .optional()
    .describe("Branch or tag name (optional for dispatch_workflow)."),
  inputs: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
    .optional()
    .describe("Workflow dispatch inputs serialized via stdin JSON."),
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

const ERROR_MARKER_RE =
  /##\[error\]|\bFAIL\b|AssertionError|TypeError|SyntaxError|ReferenceError|\bError:|Exception:|panic:|Exit status [1-9]|ELIFECYCLE|ERR_PNPM/i;
const MAX_FOCUSED_EXCERPT_CHARS = 32_000;
const MAX_ZIP_ENTRIES = 500;
const MAX_ENTRY_UNCOMPRESSED_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_UNCOMPRESSED_BYTES = 100 * 1024 * 1024;

function extractErrorFocusedExcerpt(
  lines: readonly string[],
  tailLines: number,
): { excerpt: string; truncatedHeadLines: number } {
  const totalLines = lines.length;
  if (totalLines <= tailLines) {
    return { excerpt: lines.join("\n"), truncatedHeadLines: 0 };
  }

  const ranges: Array<[number, number]> = [];
  for (let i = 0; i < totalLines; i += 1) {
    if (ERROR_MARKER_RE.test(lines[i] ?? "")) {
      const start = Math.max(0, i - 10);
      const end = Math.min(totalLines - 1, i + 20);
      const prev = ranges[ranges.length - 1];
      if (prev && start <= prev[1] + 2) {
        prev[1] = Math.max(prev[1], end);
      } else {
        ranges.push([start, end]);
      }
    }
  }

  if (ranges.length === 0) {
    const startIdx = Math.max(0, totalLines - tailLines);
    return {
      excerpt: lines.slice(startIdx).join("\n"),
      truncatedHeadLines: startIdx,
    };
  }

  const tailStart = Math.max(0, totalLines - Math.min(40, tailLines));
  const lastRange = ranges[ranges.length - 1];
  if (lastRange && tailStart <= lastRange[1] + 2) {
    lastRange[1] = totalLines - 1;
  } else {
    ranges.push([tailStart, totalLines - 1]);
  }

  const parts: string[] = [];
  let prevEnd = -1;
  for (const [start, end] of ranges) {
    if (start > prevEnd + 1) {
      parts.push(`... [skipped ${start - prevEnd - 1} lines] ...`);
    }
    for (let j = start; j <= end; j += 1) {
      parts.push(lines[j] ?? "");
    }
    prevEnd = end;
  }

  let joined = parts.join("\n");
  if (joined.length > MAX_FOCUSED_EXCERPT_CHARS) {
    joined = `... [trimmed earlier focused output]\n${joined.slice(-MAX_FOCUSED_EXCERPT_CHARS)}`;
  }

  return {
    excerpt: joined,
    truncatedHeadLines: ranges[0]?.[0] ?? 0,
  };
}

function getDeclaredZipEntrySize(entry: JSZip.JSZipObject): number | null {
  const internal = entry as unknown as {
    _data?: { uncompressedSize?: unknown };
  };
  const size = internal._data?.uncompressedSize;
  return typeof size === "number" && Number.isFinite(size) && size >= 0
    ? size
    : null;
}

async function readZipEntryBounded(
  entry: JSZip.JSZipObject,
  maxEntryBytes: number,
  maxRemainingTotalBytes: number,
): Promise<Buffer> {
  const declaredSize = getDeclaredZipEntrySize(entry);
  if (declaredSize !== null && declaredSize > maxEntryBytes) {
    throw new GhRunnerError(
      "OUTPUT_TOO_LARGE",
      `Log entry '${entry.name}' declared uncompressed size (${declaredSize} bytes) exceeds ${maxEntryBytes} bytes.`,
      "Narrow the query with 'jobNameFilter'.",
    );
  }
  if (declaredSize !== null && declaredSize > maxRemainingTotalBytes) {
    throw new GhRunnerError(
      "OUTPUT_TOO_LARGE",
      `Total uncompressed log size would exceed ${MAX_TOTAL_UNCOMPRESSED_BYTES} bytes.`,
      "Narrow the query with 'jobNameFilter'.",
    );
  }

  return await new Promise<Buffer>((resolve, reject) => {
    const stream = entry.nodeStream("nodebuffer");
    const chunks: Buffer[] = [];
    let bytesRead = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      if ("destroy" in stream && typeof stream.destroy === "function") {
        stream.destroy();
      }
      reject(err);
    };

    stream.on("data", (chunk: Buffer | Uint8Array) => {
      if (settled) {
        return;
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytesRead += buf.byteLength;
      if (bytesRead > maxEntryBytes) {
        fail(
          new GhRunnerError(
            "OUTPUT_TOO_LARGE",
            `Log entry '${entry.name}' uncompressed size exceeds ${maxEntryBytes} bytes.`,
            "Narrow the query with 'jobNameFilter'.",
          ),
        );
        return;
      }
      if (bytesRead > maxRemainingTotalBytes) {
        fail(
          new GhRunnerError(
            "OUTPUT_TOO_LARGE",
            `Total uncompressed log size exceeded ${MAX_TOTAL_UNCOMPRESSED_BYTES} bytes.`,
            "Narrow the query with 'jobNameFilter'.",
          ),
        );
        return;
      }
      chunks.push(buf);
    });

    stream.on("error", (err: unknown) => {
      fail(err instanceof Error ? err : new Error(String(err)));
    });

    stream.on("end", () => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(Buffer.concat(chunks, bytesRead));
    });
  });
}

export async function extractFailedLogsFromZip(
  zipBuffer: Buffer,
  targetJobs: readonly ActionJob[],
  options: { jobNameFilter?: string; tailLines: number; focusErrors?: boolean },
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

  if (matched.length > MAX_ZIP_ENTRIES) {
    throw new GhRunnerError(
      "OUTPUT_TOO_LARGE",
      `Workflow log archive matched ${matched.length} entries, exceeding limit (${MAX_ZIP_ENTRIES}).`,
      "Narrow the query with 'jobNameFilter'.",
    );
  }

  let totalUncompressedBytes = 0;
  const segments: ExtractedLogSegment[] = [];
  for (const entry of matched) {
    const remainingBudget =
      MAX_TOTAL_UNCOMPRESSED_BYTES - totalUncompressedBytes;
    const rawBuffer = await readZipEntryBounded(
      entry,
      MAX_ENTRY_UNCOMPRESSED_BYTES,
      remainingBudget,
    );
    totalUncompressedBytes += rawBuffer.byteLength;
    const rawText = rawBuffer.toString("utf8");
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
    if (options.focusErrors) {
      const focused = extractErrorFocusedExcerpt(lines, options.tailLines);
      segments.push({
        entryName: entry.name,
        totalLines,
        truncatedHeadLines: focused.truncatedHeadLines,
        maxLineLengthBytes,
        excerpt: focused.excerpt,
      });
    } else {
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
  }

  return segments;
}

async function fetchRunJobs(
  runner: GhRunner,
  owner: string,
  name: string,
  runId: number,
  host?: string,
  cwd?: string,
): Promise<ActionJob[]> {
  const args = [
    "api",
    `/repos/${owner}/${name}/actions/runs/${runId}/jobs`,
    "--paginate",
    "--slurp",
  ];
  appendHostnameFlag(args, host);
  const payload = await runGhJson<JobsApiPage | JobsApiPage[]>(runner, args, {
    cwd,
  });
  return flattenJobsPayload(payload);
}

interface WorkflowDefinitionItem {
  id: number;
  name: string;
  path: string;
  state: string;
}

export async function runCiLogs(
  runner: GhRunner,
  input: z.input<typeof CiLogsInputSchema>,
): Promise<Record<string, unknown>> {
  const mode = input.mode ?? "list_runs";
  const limit = input.limit ?? 10;
  const tailLines = input.tailLines ?? 150;
  const focusErrors = input.focusErrors ?? false;

  if (mode === "list_workflows") {
    const args = [
      "workflow",
      "list",
      "--limit",
      String(limit),
      "--json",
      "id,name,path,state",
    ];
    appendRepoFlag(args, input.repo);
    const workflows = await runGhJson<WorkflowDefinitionItem[]>(runner, args, {
      cwd: input.cwd,
    });
    return {
      mode: "list_workflows",
      count: workflows.length,
      workflows,
    };
  }

  if (mode === "list_runs") {
    const args = [
      "run",
      "list",
      "--limit",
      String(limit),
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
      `'runId' is required for mode='${mode}'.`,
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
    resolved.host,
    input.cwd,
  );
  const failedJobs = jobs.filter(
    (job) =>
      job.conclusion === "failure" ||
      job.conclusion === "timed_out" ||
      job.conclusion === "startup_failure",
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
    const logArgs = [
      "api",
      `/repos/${resolved.owner}/${resolved.name}/actions/runs/${input.runId}/logs`,
    ];
    appendHostnameFlag(logArgs, resolved.host);
    zipRes = await runner.runGhBuffer(logArgs, { cwd: input.cwd });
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
    tailLines,
    focusErrors,
  });

  return {
    mode: "fetch_failed_logs",
    repository: resolved.nameWithOwner,
    runId: input.runId,
    focusErrors,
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

export async function runCiAction(
  runner: GhRunner,
  input: z.input<typeof CiActionInputSchema>,
): Promise<Record<string, unknown>> {
  assertWriteAllowed("ghwf_ci_action");

  if (input.action === "dispatch_workflow") {
    if (!input.workflow?.trim()) {
      throw new GhRunnerError(
        "VALIDATION_ERROR",
        "'workflow' is required for 'dispatch_workflow'.",
        "Call ghwf_ci_logs with mode='list_workflows' to list workflow IDs or filenames.",
      );
    }
    const workflowArg = assertSafeCliArg(input.workflow, "workflow");
    const args = ["workflow", "run", workflowArg];
    appendRepoFlag(args, input.repo);
    if (input.ref?.trim()) {
      args.push("--ref", input.ref.trim());
    }
    let stdinPayload: string | undefined;
    if (input.inputs && Object.keys(input.inputs).length > 0) {
      args.push("--json");
      stdinPayload = JSON.stringify(input.inputs);
    }
    const res = await runner.runGhText(args, {
      cwd: input.cwd,
      stdin: stdinPayload,
    });
    return {
      action: "dispatch_workflow",
      workflow: input.workflow.trim(),
      output: res.stdout.trim() || "Workflow dispatch triggered.",
    };
  }

  if (!input.runId) {
    throw new GhRunnerError(
      "VALIDATION_ERROR",
      `'runId' is required for action='${input.action}'.`,
      "Provide the workflow run databaseId from ghwf_ci_logs.",
    );
  }

  if (input.action === "cancel_run") {
    const args = ["run", "cancel", String(input.runId)];
    appendRepoFlag(args, input.repo);
    const res = await runner.runGhText(args, { cwd: input.cwd });
    return {
      action: "cancel_run",
      runId: input.runId,
      output: res.stdout.trim() || "Workflow run cancellation requested.",
    };
  }

  const args = ["run", "rerun"];
  if (input.action === "rerun_job") {
    if (!input.jobId) {
      throw new GhRunnerError(
        "VALIDATION_ERROR",
        "'jobId' is required for action='rerun_job'.",
        "Inspect the run via ghwf_ci_logs(mode='inspect_run') to obtain the job id.",
      );
    }
    args.push("--job", String(input.jobId));
  } else {
    args.push(String(input.runId), "--failed");
  }
  appendRepoFlag(args, input.repo);
  if (input.debug) {
    args.push("--debug");
  }

  const res = await runner.runGhText(args, { cwd: input.cwd });
  return {
    action: input.action,
    runId: input.runId,
    ...(input.jobId ? { jobId: input.jobId } : {}),
    output: res.stdout.trim() || `Triggered '${input.action}'.`,
  };
}

export function registerCiTools(server: McpServer, runner: GhRunner): void {
  server.registerTool(
    "ghwf_ci_logs",
    {
      title: "Inspect GitHub Actions Runs & Truncation-Free Failed Logs",
      description:
        "Lists workflows/runs, inspects failed jobs/steps, and extracts failed step logs from raw ZIP archives via gh api (ignoring */system.txt, bypassing gh run view --log-failed's 64 KiB truncation bug, and optionally focusing around error markers).",
      inputSchema: CiLogsInputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => withToolBoundary(() => runCiLogs(runner, args)),
  );

  server.registerTool(
    "ghwf_ci_action",
    {
      title: "Rerun, Cancel, or Dispatch GitHub Actions Workflows",
      description:
        "Performs write CI actions: rerun failed jobs (rerun_failed), rerun a specific job (rerun_job), cancel a run (cancel_run), or trigger workflow_dispatch (dispatch_workflow). Blocked when GHWF_SECURITY_LEVEL=read_only (or GHWF_READ_ONLY=true).",
      inputSchema: CiActionInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      },
    },
    async (args) => withToolBoundary(() => runCiAction(runner, args)),
  );
}
