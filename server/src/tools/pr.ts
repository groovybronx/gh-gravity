import type { McpServer } from "@modelcontextprotocol/server";
import { GhRunner } from "../gh-runner.js";
import { withToolBoundary } from "../mcp-utils.js";
import {
  DEFAULT_DIFF_EXCLUDES,
  filterDiffByFile,
  getPrDiff,
  isNoiseFilePath,
  PrDiffInputSchema,
} from "./pr/diff.js";
import { inspectPr, PrInspectInputSchema } from "./pr/inspect.js";
import {
  executePrReviewAction,
  PrReviewActionInputSchema,
} from "./pr/review.js";
import { PrWriteInputSchema, writePullRequest } from "./pr/write.js";

export {
  DEFAULT_DIFF_EXCLUDES,
  executePrReviewAction,
  filterDiffByFile,
  getPrDiff,
  inspectPr,
  isNoiseFilePath,
  writePullRequest,
};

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
