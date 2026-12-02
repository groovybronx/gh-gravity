import * as z from "zod";
import {
  assertWriteAllowed,
  GhRunner,
  GhRunnerError,
  runGhJson,
} from "../../gh-runner.js";
import {
  appendHostnameFlag,
  appendRepoFlag,
  assertSafeCliArg,
} from "../../mcp-utils.js";
import {
  parseOwnerRepo,
  parseOwnerRepoFromUrl,
  resolveRepo,
} from "../../repo-resolver.js";

export const PrReviewActionInputSchema = z.object({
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
