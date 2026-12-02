import * as z from "zod";
import { GhRunner, GhRunnerError, runGhJson } from "../../gh-runner.js";
import {
  appendHostnameFlag,
  appendRepoFlag,
  assertSafeCliArg,
  truncateText,
} from "../../mcp-utils.js";
import { parseOwnerRepoFromUrl, resolveRepo } from "../../repo-resolver.js";

export const PrInspectInputSchema = z.object({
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
