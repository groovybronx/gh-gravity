import type { McpServer } from "@modelcontextprotocol/server";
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
  truncateText,
  withToolBoundary,
} from "../mcp-utils.js";
import {
  parseOwnerRepo,
  parseOwnerRepoFromUrl,
  resolveRepo,
} from "../repo-resolver.js";

export const DEFAULT_DIFF_EXCLUDES: readonly string[] = [
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
  "Cargo.lock",
  "poetry.lock",
  "go.sum",
  "*.min.js",
  "*.min.css",
  "*.map",
  "dist/**",
  "build/**",
];

const PrInspectInputSchema = z.object({
  mode: z
    .enum(["inspect", "list"])
    .default("inspect")
    .describe(
      "'inspect' fetches full PR metadata + inline threads; 'list' searches/lists repository PRs.",
    ),
  pr: z
    .string()
    .min(1)
    .optional()
    .describe(
      "PR number, URL, or branch name (for mode='inspect'; defaults to current branch PR).",
    ),
  repo: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Repository in 'owner/repo' format (optional inside a git workspace).",
    ),
  cwd: z
    .string()
    .min(1)
    .optional()
    .describe("Workspace directory for resolving current repo/branch."),
  unresolvedOnly: z
    .boolean()
    .default(true)
    .describe("Return only unresolved inline review threads (default true)."),
  maxThreads: z
    .number()
    .int()
    .min(1)
    .max(200)
    .default(50)
    .describe("Maximum inline review threads to return."),
  includeAllChecks: z
    .boolean()
    .default(false)
    .describe(
      "Include full statusCheckRollup array instead of compact counts + failing/pending checks (default false).",
    ),
  includeFullDiffHunks: z
    .boolean()
    .default(false)
    .describe(
      "Include untruncated diffHunk context on review threads (default false; bounded tail hunk per thread).",
    ),
  state: z
    .enum(["open", "closed", "merged", "all"])
    .default("open")
    .describe("PR state filter (for mode='list')."),
  author: z
    .string()
    .min(1)
    .optional()
    .describe("Filter PRs by author login or '@me' (for mode='list')."),
  base: z
    .string()
    .min(1)
    .optional()
    .describe("Filter PRs by base branch (for mode='list')."),
  head: z
    .string()
    .min(1)
    .optional()
    .describe("Filter PRs by head branch (for mode='list')."),
  label: z
    .string()
    .min(1)
    .optional()
    .describe("Filter PRs by label (for mode='list')."),
  search: z
    .string()
    .min(1)
    .optional()
    .describe("GitHub search query filter (for mode='list')."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(20)
    .describe("Maximum PRs to return (for mode='list')."),
});

const PrDiffInputSchema = z.object({
  pr: z
    .string()
    .min(1)
    .optional()
    .describe(
      "PR number, URL, or branch name (defaults to current branch PR).",
    ),
  repo: z
    .string()
    .min(1)
    .optional()
    .describe("Repository in 'owner/repo' format."),
  cwd: z
    .string()
    .min(1)
    .optional()
    .describe("Workspace directory for resolving current repo/branch."),
  mode: z
    .enum(["summary", "patch"])
    .default("summary")
    .describe(
      "'summary' lists changed files + counts; 'patch' returns filtered unified diff.",
    ),
  filePath: z
    .string()
    .min(1)
    .optional()
    .describe("Filter patch output to a single file path."),
  excludePatterns: z
    .array(z.string().min(1))
    .optional()
    .describe("Additional glob patterns to exclude from patch output."),
  includeNoise: z
    .boolean()
    .default(false)
    .describe(
      "Include lockfiles and generated build artifacts normally excluded by default.",
    ),
  startLine: z
    .number()
    .int()
    .min(1)
    .default(1)
    .describe("1-based starting line for patch pagination."),
  maxLines: z
    .number()
    .int()
    .min(10)
    .max(2000)
    .default(300)
    .describe("Maximum diff lines to return per call."),
});

const PrReviewActionInputSchema = z.object({
  action: z.enum([
    "reply_thread",
    "resolve_thread",
    "unresolve_thread",
    "create_inline_comment",
    "submit_review",
  ]),
  repo: z
    .string()
    .min(1)
    .optional()
    .describe("Repository in 'owner/repo' format."),
  cwd: z.string().min(1).optional().describe("Workspace directory."),
  pr: z
    .string()
    .min(1)
    .optional()
    .describe(
      "PR number, URL, or branch (for submit_review or create_inline_comment; defaults to current branch PR).",
    ),
  threadId: z
    .string()
    .min(1)
    .optional()
    .describe(
      "GraphQL node ID of the review thread (required for reply/resolve/unresolve).",
    ),
  body: z
    .string()
    .optional()
    .describe(
      "Markdown body for reply_thread, create_inline_comment, or submit_review.",
    ),
  event: z
    .enum(["COMMENT", "APPROVE", "REQUEST_CHANGES"])
    .optional()
    .describe("Review decision for submit_review."),
  path: z
    .string()
    .min(1)
    .optional()
    .describe("Relative file path in the PR diff (for create_inline_comment)."),
  line: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Target line number in the file (for create_inline_comment)."),
  startLine: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      "Optional starting line for a multi-line comment (for create_inline_comment).",
    ),
  side: z
    .enum(["RIGHT", "LEFT"])
    .default("RIGHT")
    .describe(
      "Diff side for inline comment ('RIGHT' for new/added lines, 'LEFT' for deleted lines).",
    ),
  commitId: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Optional commit SHA (auto-resolved from PR headRefOid when omitted).",
    ),
});

const PrWriteInputSchema = z.object({
  action: z.enum([
    "create",
    "update",
    "close",
    "reopen",
    "ready",
    "convert_to_draft",
    "merge",
  ]),
  repo: z
    .string()
    .min(1)
    .optional()
    .describe("Repository in 'owner/repo' format."),
  cwd: z.string().min(1).optional().describe("Workspace directory."),
  pr: z
    .string()
    .min(1)
    .optional()
    .describe(
      "PR number, URL, or branch (required for update/close/reopen/ready/convert_to_draft/merge if not on PR branch).",
    ),
  title: z.string().min(1).optional().describe("Pull request title."),
  body: z
    .string()
    .optional()
    .describe(
      "Pull request description or closing/merge comment (passed safely via stdin where supported).",
    ),
  base: z
    .string()
    .min(1)
    .optional()
    .describe("Target base branch (for 'create' or 'update')."),
  head: z
    .string()
    .min(1)
    .optional()
    .describe("Source head branch (for 'create')."),
  draft: z.boolean().optional().describe("Create PR as draft (for 'create')."),
  addLabels: z.array(z.string().min(1)).optional().describe("Labels to add."),
  removeLabels: z
    .array(z.string().min(1))
    .optional()
    .describe("Labels to remove (for 'update')."),
  mergeMethod: z
    .enum(["merge", "squash", "rebase"])
    .default("merge")
    .describe("Merge strategy for action='merge'."),
  deleteBranch: z
    .boolean()
    .optional()
    .describe("Delete branch on close or merge."),
  autoMerge: z
    .boolean()
    .optional()
    .describe("Enable auto-merge when checks pass (for action='merge')."),
  subject: z
    .string()
    .min(1)
    .optional()
    .describe("Custom merge commit subject (for action='merge')."),
});

interface PrViewPayload {
  number: number;
  url: string;
  title: string;
  body: string;
  state: string;
  isDraft: boolean;
  mergeable: string;
  mergeStateStatus: string;
  reviewDecision: string | null;
  author: { login: string } | null;
  baseRefName: string;
  headRefName: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  statusCheckRollup?: Array<Record<string, unknown>>;
  comments?: Array<{
    author: { login: string } | null;
    body: string;
    createdAt: string;
  }>;
  reviews?: Array<{
    author: { login: string } | null;
    state: string;
    body: string;
    submittedAt: string;
  }>;
}

interface ReviewThreadCommentNode {
  id: string;
  author: { login: string } | null;
  body: string;
  createdAt: string;
  diffHunk: string;
  url: string;
}

interface ReviewThreadNode {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string | null;
  line: number | null;
  originalLine: number | null;
  diffSide: string | null;
  comments: {
    nodes: ReviewThreadCommentNode[];
  };
}

interface GraphQlThreadsResponse {
  data?: {
    repository?: {
      pullRequest?: {
        reviewThreads?: {
          pageInfo: { hasNextPage: boolean; endCursor: string | null };
          nodes: ReviewThreadNode[];
        };
      } | null;
    } | null;
  };
  errors?: Array<{ message: string }>;
}

const REVIEW_THREADS_QUERY = `
query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 50, after: $after) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          id
          isResolved
          isOutdated
          path
          line
          originalLine
          diffSide
          comments(first: 20) {
            nodes {
              id
              author { login }
              body
              createdAt
              diffHunk
              url
            }
          }
        }
      }
    }
  }
}`;

export function filterDiffByFile(rawDiff: string, filePath: string): string {
  const normalizedTarget = filePath
    .replace(/^\/+/, "")
    .replace(/^a\//, "")
    .replace(/^b\//, "");
  const sections = rawDiff.split(/(?=^diff --git )/m);
  const matched = sections.filter((section) => {
    const firstLine = section.split(/\r?\n/, 1)[0] ?? "";
    const quotedMatch = /^diff --git "a\/(.+?)" "b\/(.+)"$/.exec(firstLine);
    if (quotedMatch) {
      return (
        quotedMatch[1] === normalizedTarget ||
        quotedMatch[2] === normalizedTarget
      );
    }
    const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(firstLine);
    if (!match) {
      return false;
    }
    return match[1] === normalizedTarget || match[2] === normalizedTarget;
  });
  return matched.join("");
}

export function isNoiseFilePath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  const base = lower.split("/").pop() ?? lower;
  if (
    base === "package-lock.json" ||
    base === "pnpm-lock.yaml" ||
    base === "yarn.lock" ||
    base === "bun.lockb" ||
    base === "cargo.lock" ||
    base === "poetry.lock" ||
    base === "go.sum"
  ) {
    return true;
  }
  if (
    base.endsWith(".min.js") ||
    base.endsWith(".min.css") ||
    base.endsWith(".map")
  ) {
    return true;
  }
  return lower.startsWith("dist/") || lower.startsWith("build/");
}

const MAX_PR_BODY_CHARS = 4_000;
const MAX_PR_COMMENT_CHARS = 1_500;
const MAX_PR_GENERAL_COMMENTS = 20;
const MAX_PR_REVIEWS = 20;
const MAX_DIFF_HUNK_LINES = 12;
const MAX_DIFF_HUNK_CHARS = 800;

function compactDiffHunk(
  hunk: string,
  includeFull: boolean,
): { diffHunk: string; truncated: boolean } {
  if (includeFull || !hunk) {
    return { diffHunk: hunk, truncated: false };
  }
  const lines = hunk.split(/\r?\n/);
  let truncated = false;
  let scoped = hunk;
  if (lines.length > MAX_DIFF_HUNK_LINES) {
    scoped = lines.slice(-MAX_DIFF_HUNK_LINES).join("\n");
    truncated = true;
  }
  if (scoped.length > MAX_DIFF_HUNK_CHARS) {
    scoped = scoped.slice(-MAX_DIFF_HUNK_CHARS);
    truncated = true;
  }
  return {
    diffHunk: truncated ? `... [truncated earlier hunk]\n${scoped}` : scoped,
    truncated,
  };
}

function summarizeStatusChecks(
  checks: readonly Record<string, unknown>[],
  includeAllChecks: boolean,
): Record<string, unknown> {
  let passed = 0;
  let failed = 0;
  let pending = 0;
  let skippedOrNeutral = 0;
  const failingChecks: Record<string, unknown>[] = [];
  const pendingChecks: Record<string, unknown>[] = [];

  for (const check of checks) {
    const conclusion = String(check.conclusion ?? "").toUpperCase();
    const state = String(check.state ?? "").toUpperCase();
    const status = String(check.status ?? "").toUpperCase();
    const outcome = conclusion || state || status;

    if (
      outcome === "FAILURE" ||
      outcome === "ERROR" ||
      outcome === "TIMED_OUT" ||
      outcome === "ACTION_REQUIRED" ||
      outcome === "CANCELLED" ||
      outcome === "STARTUP_FAILURE"
    ) {
      failed += 1;
      failingChecks.push(check);
    } else if (
      outcome === "PENDING" ||
      outcome === "IN_PROGRESS" ||
      outcome === "QUEUED" ||
      outcome === "WAITING" ||
      outcome === "REQUESTED" ||
      outcome === "EXPECTED" ||
      (!conclusion && !state && status !== "COMPLETED")
    ) {
      pending += 1;
      pendingChecks.push(check);
    } else if (outcome === "SUCCESS") {
      passed += 1;
    } else {
      skippedOrNeutral += 1;
    }
  }

  return {
    total: checks.length,
    passed,
    failed,
    pending,
    skippedOrNeutral,
    failingChecks,
    pendingChecks,
    ...(includeAllChecks ? { allChecks: checks } : {}),
  };
}

interface PrListItem {
  number: number;
  url: string;
  title: string;
  state: string;
  isDraft: boolean;
  author: { login: string } | null;
  baseRefName: string;
  headRefName: string;
  reviewDecision: string | null;
  updatedAt: string;
  labels?: Array<{ name: string }>;
}

export async function inspectPr(
  runner: GhRunner,
  input: z.input<typeof PrInspectInputSchema>,
): Promise<Record<string, unknown>> {
  if ((input.mode ?? "inspect") === "list") {
    const args = [
      "pr",
      "list",
      "--state",
      input.state ?? "open",
      "--limit",
      String(input.limit ?? 20),
      "--json",
      "number,url,title,state,isDraft,author,baseRefName,headRefName,reviewDecision,updatedAt,labels",
    ];
    appendRepoFlag(args, input.repo);
    if (input.author?.trim()) {
      args.push("--author", assertSafeCliArg(input.author, "author"));
    }
    if (input.base?.trim()) {
      args.push("--base", assertSafeCliArg(input.base, "base"));
    }
    if (input.head?.trim()) {
      args.push("--head", assertSafeCliArg(input.head, "head"));
    }
    if (input.label?.trim()) {
      args.push("--label", assertSafeCliArg(input.label, "label"));
    }
    if (input.search?.trim()) {
      args.push("--search", input.search.trim());
    }

    const items = await runGhJson<PrListItem[]>(runner, args, {
      cwd: input.cwd,
    });
    return {
      mode: "list",
      count: items.length,
      pullRequests: items.map((item) => ({
        number: item.number,
        url: item.url,
        title: item.title,
        state: item.state,
        isDraft: item.isDraft,
        author: item.author?.login ?? "unknown",
        baseRefName: item.baseRefName,
        headRefName: item.headRefName,
        reviewDecision: item.reviewDecision,
        updatedAt: item.updatedAt,
        labels: (item.labels ?? []).map((l) => l.name),
      })),
    };
  }

  const unresolvedOnly = input.unresolvedOnly ?? true;
  const maxThreads = input.maxThreads ?? 50;
  const includeAllChecks = input.includeAllChecks ?? false;
  const includeFullDiffHunks = input.includeFullDiffHunks ?? false;

  const viewArgs = ["pr", "view"];
  if (input.pr) {
    viewArgs.push(assertSafeCliArg(input.pr, "pr"));
  }
  appendRepoFlag(viewArgs, input.repo);
  viewArgs.push(
    "--json",
    "number,url,title,body,state,isDraft,mergeable,mergeStateStatus,reviewDecision,author,baseRefName,headRefName,additions,deletions,changedFiles,statusCheckRollup,comments,reviews",
  );

  const prView = await runGhJson<PrViewPayload>(runner, viewArgs, {
    cwd: input.cwd,
  });

  const fromUrl = parseOwnerRepoFromUrl(prView.url);
  const resolved =
    fromUrl ??
    (await resolveRepo(runner, { repo: input.repo, cwd: input.cwd }));

  const allThreads: ReviewThreadNode[] = [];
  let cursor: string | null = null;
  let hasNextPage = true;
  let pages = 0;
  let unresolvedCollected = 0;

  while (
    hasNextPage &&
    pages < 5 &&
    (unresolvedOnly
      ? unresolvedCollected < maxThreads
      : allThreads.length < maxThreads)
  ) {
    pages += 1;
    const gqlArgs = [
      "api",
      "graphql",
      "-f",
      `query=${REVIEW_THREADS_QUERY}`,
      "-f",
      `owner=${resolved.owner}`,
      "-f",
      `name=${resolved.name}`,
      "-F",
      `number=${prView.number}`,
    ];
    appendHostnameFlag(gqlArgs, resolved.host);
    if (cursor) {
      gqlArgs.push("-f", `after=${cursor}`);
    }

    const gqlRes = await runGhJson<GraphQlThreadsResponse>(runner, gqlArgs, {
      cwd: input.cwd,
    });
    if (gqlRes.errors && gqlRes.errors.length > 0) {
      throw new GhRunnerError(
        "COMMAND_FAILED",
        `GraphQL reviewThreads query failed: ${gqlRes.errors.map((e) => e.message).join("; ")}`,
        "Verify repository permissions and PR number.",
      );
    }

    const connection = gqlRes.data?.repository?.pullRequest?.reviewThreads;
    if (!connection) {
      break;
    }
    allThreads.push(...connection.nodes);
    unresolvedCollected += connection.nodes.filter((t) => !t.isResolved).length;
    hasNextPage = connection.pageInfo.hasNextPage;
    cursor = connection.pageInfo.endCursor;
  }

  const unresolvedCount = allThreads.filter((t) => !t.isResolved).length;
  const resolvedCount = allThreads.length - unresolvedCount;
  const outdatedCount = allThreads.filter((t) => t.isOutdated).length;

  const filteredThreads = (
    unresolvedOnly ? allThreads.filter((t) => !t.isResolved) : allThreads
  )
    .slice(0, maxThreads)
    .map((thread) => {
      const rawHunk = thread.comments.nodes[0]?.diffHunk ?? "";
      const hunk = compactDiffHunk(rawHunk, includeFullDiffHunks);
      return {
        threadId: thread.id,
        isResolved: thread.isResolved,
        isOutdated: thread.isOutdated,
        path: thread.path,
        line: thread.line ?? thread.originalLine,
        diffSide: thread.diffSide,
        ...(hunk.diffHunk ? { diffHunk: hunk.diffHunk } : {}),
        ...(hunk.truncated ? { diffHunkTruncated: true } : {}),
        ...(thread.comments.nodes.length >= 20
          ? { commentsTruncated: true }
          : {}),
        comments: thread.comments.nodes.map((c) => {
          const body = truncateText(c.body ?? "", MAX_PR_COMMENT_CHARS);
          return {
            id: c.id,
            author: c.author?.login ?? "unknown",
            body: body.text,
            ...(body.truncated ? { truncated: true } : {}),
            createdAt: c.createdAt,
            url: c.url,
          };
        }),
      };
    });

  const prBody = truncateText(prView.body ?? "", MAX_PR_BODY_CHARS);
  const allGeneralComments = prView.comments ?? [];
  const generalComments = allGeneralComments
    .slice(-MAX_PR_GENERAL_COMMENTS)
    .map((c) => {
      const body = truncateText(c.body ?? "", MAX_PR_COMMENT_CHARS);
      return {
        author: c.author?.login ?? "unknown",
        body: body.text,
        ...(body.truncated ? { truncated: true } : {}),
        createdAt: c.createdAt,
      };
    });

  const rawReviews = prView.reviews ?? [];
  const meaningfulReviews = includeAllChecks
    ? rawReviews
    : rawReviews.filter(
        (r) => r.state !== "COMMENTED" || (r.body && r.body.trim().length > 0),
      );
  const reviews = meaningfulReviews.slice(-MAX_PR_REVIEWS).map((r) => {
    const body = truncateText(r.body ?? "", MAX_PR_COMMENT_CHARS);
    return {
      author: r.author?.login ?? "unknown",
      state: r.state,
      body: body.text,
      ...(body.truncated ? { truncated: true } : {}),
      submittedAt: r.submittedAt,
    };
  });

  return {
    pullRequest: {
      number: prView.number,
      url: prView.url,
      title: prView.title,
      body: prBody.text,
      ...(prBody.truncated ? { bodyTruncated: true } : {}),
      state: prView.state,
      isDraft: prView.isDraft,
      author: prView.author?.login ?? "unknown",
      baseRefName: prView.baseRefName,
      headRefName: prView.headRefName,
      mergeable: prView.mergeable,
      mergeStateStatus: prView.mergeStateStatus,
      reviewDecision: prView.reviewDecision,
      stats: {
        additions: prView.additions,
        deletions: prView.deletions,
        changedFiles: prView.changedFiles,
      },
      statusChecks: summarizeStatusChecks(
        prView.statusCheckRollup ?? [],
        includeAllChecks,
      ),
      totalGeneralComments: allGeneralComments.length,
      generalComments,
      totalReviews: rawReviews.length,
      reviews,
    },
    inlineReviewThreadsSummary: {
      totalThreads: allThreads.length,
      unresolvedCount,
      resolvedCount,
      outdatedCount,
      truncatedByPagination: hasNextPage,
    },
    inlineReviewThreads: filteredThreads,
  };
}

export async function getPrDiff(
  runner: GhRunner,
  input: z.infer<typeof PrDiffInputSchema>,
): Promise<Record<string, unknown>> {
  if (input.mode === "summary") {
    const args = ["pr", "view"];
    if (input.pr) {
      args.push(assertSafeCliArg(input.pr, "pr"));
    }
    appendRepoFlag(args, input.repo);
    args.push("--json", "number,url,additions,deletions,changedFiles,files");

    const data = await runGhJson<{
      number: number;
      url: string;
      additions: number;
      deletions: number;
      changedFiles: number;
      files: Array<{ path: string; additions: number; deletions: number }>;
    }>(runner, args, { cwd: input.cwd });

    return {
      mode: "summary",
      number: data.number,
      url: data.url,
      additions: data.additions,
      deletions: data.deletions,
      changedFiles: data.changedFiles,
      files: data.files.map((f) => ({
        path: f.path,
        additions: f.additions,
        deletions: f.deletions,
        filteredByDefault: !input.includeNoise && isNoiseFilePath(f.path),
      })),
    };
  }

  const diffArgs = ["pr", "diff"];
  if (input.pr) {
    diffArgs.push(assertSafeCliArg(input.pr, "pr"));
  }
  appendRepoFlag(diffArgs, input.repo);
  diffArgs.push("--color", "never");

  const excludes = new Set<string>();
  if (!input.includeNoise && !input.filePath) {
    for (const pattern of DEFAULT_DIFF_EXCLUDES) {
      excludes.add(pattern);
    }
  }
  for (const custom of input.excludePatterns ?? []) {
    excludes.add(custom);
  }
  for (const pattern of excludes) {
    diffArgs.push("--exclude", pattern);
  }

  const res = await runner.runGhText(diffArgs, { cwd: input.cwd });
  const scopedDiff = input.filePath
    ? filterDiffByFile(res.stdout, input.filePath)
    : res.stdout;

  if (input.filePath && scopedDiff.trim().length === 0) {
    return {
      mode: "patch",
      filePath: input.filePath,
      totalLines: 0,
      hasMore: false,
      patch: "",
      note: `No diff found for '${input.filePath}' in this pull request.`,
    };
  }

  const allLines = scopedDiff.split(/\r?\n/);
  const startIdx = input.startLine - 1;
  const slice = allLines.slice(startIdx, startIdx + input.maxLines);
  const nextStartLine = startIdx + slice.length + 1;
  const hasMore = startIdx + slice.length < allLines.length;

  return {
    mode: "patch",
    ...(input.filePath ? { filePath: input.filePath } : {}),
    excludedPatterns: [...excludes],
    startLine: input.startLine,
    returnedLines: slice.length,
    totalLines: allLines.length,
    hasMore,
    ...(hasMore ? { nextStartLine } : {}),
    patch: slice.join("\n"),
  };
}

export async function executePrReviewAction(
  runner: GhRunner,
  input: z.input<typeof PrReviewActionInputSchema>,
): Promise<Record<string, unknown>> {
  assertWriteAllowed("ghwf_pr_review_action");

  if (input.action === "create_inline_comment") {
    if (!input.path?.trim() || !input.line || !input.body?.trim()) {
      throw new GhRunnerError(
        "VALIDATION_ERROR",
        "'path', 'line', and non-empty 'body' are required for 'create_inline_comment'.",
        "Specify the target file path, 1-based line number, and comment body.",
      );
    }

    const viewArgs = ["pr", "view"];
    if (input.pr) {
      viewArgs.push(assertSafeCliArg(input.pr, "pr"));
    }
    appendRepoFlag(viewArgs, input.repo);
    viewArgs.push("--json", "number,url,headRefOid");
    const prRef = await runGhJson<{
      number: number;
      url: string;
      headRefOid: string;
    }>(runner, viewArgs, { cwd: input.cwd });

    const fromUrl = parseOwnerRepoFromUrl(prRef.url);
    const resolved =
      fromUrl ??
      (await resolveRepo(runner, { repo: input.repo, cwd: input.cwd }));
    const commitId = input.commitId?.trim() || prRef.headRefOid;
    const side = input.side ?? "RIGHT";

    const payload: Record<string, unknown> = {
      body: input.body,
      commit_id: commitId,
      path: input.path.trim(),
      line: input.line,
      side,
    };
    if (input.startLine !== undefined) {
      payload.start_line = input.startLine;
      payload.start_side = side;
    }

    const inlineApiArgs = [
      "api",
      "-X",
      "POST",
      `/repos/${resolved.owner}/${resolved.name}/pulls/${prRef.number}/comments`,
      "--input",
      "-",
    ];
    appendHostnameFlag(inlineApiArgs, resolved.host);
    const created = await runGhJson<Record<string, unknown>>(
      runner,
      inlineApiArgs,
      { cwd: input.cwd, stdin: JSON.stringify(payload) },
    );

    return {
      action: "create_inline_comment",
      comment: {
        id: created.id ?? null,
        url: created.html_url ?? null,
        path: created.path ?? input.path.trim(),
        line: created.line ?? input.line,
        side: created.side ?? side,
        createdAt: created.created_at ?? null,
      },
    };
  }

  if (input.action === "reply_thread") {
    if (!input.threadId || !input.body?.trim()) {
      throw new GhRunnerError(
        "VALIDATION_ERROR",
        "Both 'threadId' and non-empty 'body' are required for 'reply_thread'.",
        "Inspect the PR with ghwf_pr_inspect to obtain the threadId.",
      );
    }
    const mutation = `
      mutation($threadId: ID!, $body: String!) {
        addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $threadId, body: $body }) {
          comment { id url createdAt }
        }
      }`;
    const explicitHost = input.repo
      ? parseOwnerRepo(input.repo).host
      : undefined;
    const replyArgs = [
      "api",
      "graphql",
      "-f",
      `query=${mutation}`,
      "-f",
      `threadId=${input.threadId}`,
      "-f",
      `body=${input.body}`,
    ];
    appendHostnameFlag(replyArgs, explicitHost);
    const res = await runGhJson<{
      data?: {
        addPullRequestReviewThreadReply?: {
          comment?: { id: string; url: string; createdAt: string };
        };
      };
      errors?: Array<{ message: string }>;
    }>(runner, replyArgs, { cwd: input.cwd });
    if (res.errors?.length) {
      throw new GhRunnerError(
        "COMMAND_FAILED",
        res.errors.map((e) => e.message).join("; "),
        "Verify threadId and permissions.",
      );
    }
    return {
      action: "reply_thread",
      comment: res.data?.addPullRequestReviewThreadReply?.comment ?? null,
    };
  }

  if (
    input.action === "resolve_thread" ||
    input.action === "unresolve_thread"
  ) {
    if (!input.threadId) {
      throw new GhRunnerError(
        "VALIDATION_ERROR",
        `'threadId' is required for '${input.action}'.`,
        "Inspect the PR with ghwf_pr_inspect to obtain the threadId.",
      );
    }
    const mutationName =
      input.action === "resolve_thread"
        ? "resolveReviewThread"
        : "unresolveReviewThread";
    const mutation = `
      mutation($threadId: ID!) {
        ${mutationName}(input: { threadId: $threadId }) {
          thread { id isResolved }
        }
      }`;
    const explicitHost = input.repo
      ? parseOwnerRepo(input.repo).host
      : undefined;
    const resolveArgs = [
      "api",
      "graphql",
      "-f",
      `query=${mutation}`,
      "-f",
      `threadId=${input.threadId}`,
    ];
    appendHostnameFlag(resolveArgs, explicitHost);
    const res = await runGhJson<{
      data?: Record<string, { thread?: { id: string; isResolved: boolean } }>;
      errors?: Array<{ message: string }>;
    }>(runner, resolveArgs, { cwd: input.cwd });
    if (res.errors?.length) {
      throw new GhRunnerError(
        "COMMAND_FAILED",
        res.errors.map((e) => e.message).join("; "),
        "Verify threadId and permissions.",
      );
    }
    return {
      action: input.action,
      thread: res.data?.[mutationName]?.thread ?? null,
    };
  }

  if (!input.event) {
    throw new GhRunnerError(
      "VALIDATION_ERROR",
      "'event' (COMMENT | APPROVE | REQUEST_CHANGES) is required for 'submit_review'.",
      "Specify event and an optional body.",
    );
  }
  if (input.event === "REQUEST_CHANGES" && !input.body?.trim()) {
    throw new GhRunnerError(
      "VALIDATION_ERROR",
      "A non-empty 'body' is required when requesting changes.",
      "Provide clear review feedback in 'body'.",
    );
  }

  const reviewArgs = ["pr", "review"];
  if (input.pr) {
    reviewArgs.push(assertSafeCliArg(input.pr, "pr"));
  }
  appendRepoFlag(reviewArgs, input.repo);

  const eventFlagMap: Record<
    "COMMENT" | "APPROVE" | "REQUEST_CHANGES",
    string
  > = {
    COMMENT: "--comment",
    APPROVE: "--approve",
    REQUEST_CHANGES: "--request-changes",
  };
  reviewArgs.push(eventFlagMap[input.event]);

  if (input.body !== undefined && input.body.length > 0) {
    reviewArgs.push("--body-file", "-");
  }

  const res = await runner.runGhText(reviewArgs, {
    cwd: input.cwd,
    stdin: input.body && input.body.length > 0 ? input.body : undefined,
  });
  return {
    action: "submit_review",
    event: input.event,
    output: res.stdout.trim() || "Review submitted.",
  };
}

export async function writePullRequest(
  runner: GhRunner,
  input: z.input<typeof PrWriteInputSchema>,
): Promise<Record<string, unknown>> {
  assertWriteAllowed("ghwf_pr_write");

  if (input.action === "create") {
    if (!input.title?.trim()) {
      throw new GhRunnerError(
        "VALIDATION_ERROR",
        "'title' is required when creating a pull request.",
        "Provide a clear PR title.",
      );
    }
    const args = ["pr", "create", "--title", input.title.trim()];
    appendRepoFlag(args, input.repo);
    if (input.base) {
      args.push("--base", input.base);
    }
    if (input.head) {
      args.push("--head", input.head);
    }
    if (input.draft) {
      args.push("--draft");
    }
    for (const label of input.addLabels ?? []) {
      args.push("--label", label);
    }
    args.push("--body-file", "-");

    const res = await runner.runGhText(args, {
      cwd: input.cwd,
      stdin: input.body ?? "",
    });
    return {
      action: "create",
      url: res.stdout.trim(),
    };
  }

  if (input.action === "close") {
    const args = ["pr", "close"];
    if (input.pr) {
      args.push(assertSafeCliArg(input.pr, "pr"));
    }
    appendRepoFlag(args, input.repo);
    if (input.deleteBranch) {
      args.push("--delete-branch");
    }
    if (input.body?.trim()) {
      args.push("--comment", input.body.trim());
    }
    const res = await runner.runGhText(args, { cwd: input.cwd });
    return {
      action: "close",
      output: res.stdout.trim() || "Pull request closed.",
    };
  }

  if (input.action === "reopen") {
    const args = ["pr", "reopen"];
    if (input.pr) {
      args.push(assertSafeCliArg(input.pr, "pr"));
    }
    appendRepoFlag(args, input.repo);
    if (input.body?.trim()) {
      args.push("--comment", input.body.trim());
    }
    const res = await runner.runGhText(args, { cwd: input.cwd });
    return {
      action: "reopen",
      output: res.stdout.trim() || "Pull request reopened.",
    };
  }

  if (input.action === "ready" || input.action === "convert_to_draft") {
    const args = ["pr", "ready"];
    if (input.pr) {
      args.push(assertSafeCliArg(input.pr, "pr"));
    }
    appendRepoFlag(args, input.repo);
    if (input.action === "convert_to_draft") {
      args.push("--undo");
    }
    const res = await runner.runGhText(args, { cwd: input.cwd });
    return {
      action: input.action,
      output:
        res.stdout.trim() ||
        (input.action === "ready"
          ? "Pull request marked ready for review."
          : "Pull request converted to draft."),
    };
  }

  if (input.action === "merge") {
    const args = ["pr", "merge"];
    if (input.pr) {
      args.push(assertSafeCliArg(input.pr, "pr"));
    }
    appendRepoFlag(args, input.repo);
    const mergeMethod = input.mergeMethod ?? "merge";
    const methodFlagMap: Record<"merge" | "squash" | "rebase", string> = {
      merge: "--merge",
      squash: "--squash",
      rebase: "--rebase",
    };
    args.push(methodFlagMap[mergeMethod]);
    if (input.deleteBranch) {
      args.push("--delete-branch");
    }
    if (input.autoMerge) {
      args.push("--auto");
    }
    if (input.subject?.trim()) {
      args.push("--subject", input.subject.trim());
    }
    if (input.body !== undefined && input.body.length > 0) {
      args.push("--body-file", "-");
    }
    const res = await runner.runGhText(args, {
      cwd: input.cwd,
      stdin: input.body && input.body.length > 0 ? input.body : undefined,
    });
    return {
      action: "merge",
      mergeMethod,
      output: res.stdout.trim() || "Pull request merged.",
    };
  }

  if (
    input.title === undefined &&
    input.base === undefined &&
    input.body === undefined &&
    !(input.addLabels && input.addLabels.length > 0) &&
    !(input.removeLabels && input.removeLabels.length > 0)
  ) {
    throw new GhRunnerError(
      "VALIDATION_ERROR",
      "At least one field (title, base, body, or labels) is required for action='update'.",
      "Provide one or more fields to update.",
    );
  }

  const args = ["pr", "edit"];
  if (input.pr) {
    args.push(assertSafeCliArg(input.pr, "pr"));
  }
  appendRepoFlag(args, input.repo);
  if (input.title) {
    args.push("--title", input.title);
  }
  if (input.base) {
    args.push("--base", input.base);
  }
  for (const label of input.addLabels ?? []) {
    args.push("--add-label", label);
  }
  for (const label of input.removeLabels ?? []) {
    args.push("--remove-label", label);
  }
  if (input.body !== undefined) {
    args.push("--body-file", "-");
  }

  const res = await runner.runGhText(args, {
    cwd: input.cwd,
    stdin: input.body,
  });
  return {
    action: "update",
    output: res.stdout.trim() || "Pull request updated.",
  };
}

export function registerPrTools(server: McpServer, runner: GhRunner): void {
  server.registerTool(
    "ghwf_pr_inspect",
    {
      title: "Inspect or List Pull Requests & Inline Review Threads",
      description:
        "Lists/filters PRs (mode='list') or fetches full PR metadata, summarized statusChecks, reviews, comments, and GraphQL inline reviewThreads (mode='inspect').",
      inputSchema: PrInspectInputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => withToolBoundary(() => inspectPr(runner, args)),
  );

  server.registerTool(
    "ghwf_pr_diff",
    {
      title: "Inspect Filtered Pull Request Diff",
      description:
        "Inspects PR changes with noise filtering (lockfiles and dist/build excluded by default). Use mode='summary' first, then mode='patch' with optional filePath and line pagination.",
      inputSchema: PrDiffInputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => withToolBoundary(() => getPrDiff(runner, args)),
  );

  server.registerTool(
    "ghwf_pr_review_action",
    {
      title: "Create Inline Comment, Reply, Resolve, or Submit PR Review",
      description:
        "Performs PR review actions: create a new inline comment on a diff line (create_inline_comment), reply/resolve/unresolve a thread, or submit a review (COMMENT, APPROVE, REQUEST_CHANGES). Blocked when GHWF_SECURITY_LEVEL=read_only (or GHWF_READ_ONLY=true).",
      inputSchema: PrReviewActionInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      },
    },
    async (args) => withToolBoundary(() => executePrReviewAction(runner, args)),
  );

  server.registerTool(
    "ghwf_pr_write",
    {
      title: "Create, Update, Close, Ready, or Merge Pull Request",
      description:
        "Manages PR lifecycle: create, update, close, reopen, ready, convert_to_draft, or merge (using stdin Markdown piping via --body-file - where applicable). Blocked when GHWF_SECURITY_LEVEL=read_only (or GHWF_READ_ONLY=true).",
      inputSchema: PrWriteInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      },
    },
    async (args) => withToolBoundary(() => writePullRequest(runner, args)),
  );
}
