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
  truncateText,
  withToolBoundary,
} from "../mcp-utils.js";
import { resolveRepo } from "../repo-resolver.js";

const IssueSearchInputSchema = z.object({
  source: z
    .enum(["issues", "discussions"])
    .default("issues")
    .describe("Target 'issues' (default) or GitHub 'discussions'."),
  mode: z
    .enum(["list", "view"])
    .default("list")
    .describe(
      "'list' searches/lists items; 'view' fetches a specific issue or discussion.",
    ),
  repo: z
    .string()
    .min(1)
    .optional()
    .describe("Repository in 'owner/repo' format."),
  cwd: z.string().min(1).optional().describe("Workspace directory."),
  query: z
    .string()
    .optional()
    .describe("Search query string (for mode='list')."),
  state: z
    .enum(["open", "closed", "all"])
    .default("open")
    .describe("Issue state filter (for source='issues', mode='list')."),
  labels: z
    .array(z.string().min(1))
    .optional()
    .describe("Filter by labels (for source='issues', mode='list')."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(20)
    .describe("Maximum items to return (for mode='list')."),
  issueNumber: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Issue or discussion number (required for mode='view')."),
  maxComments: z
    .number()
    .int()
    .min(0)
    .max(50)
    .default(15)
    .describe("Maximum comments to return in mode='view'."),
});

const IssueWriteInputSchema = z.object({
  action: z.enum(["create", "update", "comment", "close", "reopen"]),
  repo: z
    .string()
    .min(1)
    .optional()
    .describe("Repository in 'owner/repo' format."),
  cwd: z.string().min(1).optional().describe("Workspace directory."),
  issueNumber: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Issue number (required for update, comment, close, reopen)."),
  title: z
    .string()
    .min(1)
    .optional()
    .describe("Issue title (required for create)."),
  body: z
    .string()
    .optional()
    .describe("Markdown body/comment (passed safely via stdin --body-file -)."),
  addLabels: z.array(z.string().min(1)).optional().describe("Labels to add."),
  removeLabels: z
    .array(z.string().min(1))
    .optional()
    .describe("Labels to remove (for update)."),
  addAssignees: z
    .array(z.string().min(1))
    .optional()
    .describe("Assignees to add (supports '@me')."),
  removeAssignees: z
    .array(z.string().min(1))
    .optional()
    .describe("Assignees to remove (for update)."),
  closeReason: z
    .enum(["completed", "not planned", "duplicate"])
    .optional()
    .describe("Close reason (for action='close')."),
});

interface IssueListItem {
  number: number;
  title: string;
  state: string;
  url: string;
  createdAt: string;
  updatedAt: string;
  author: { login: string } | null;
  labels: Array<{ name: string }>;
}

interface IssueViewPayload extends IssueListItem {
  body: string;
  comments: Array<{
    author: { login: string } | null;
    body: string;
    createdAt: string;
  }>;
}

interface DiscussionNode {
  number: number;
  title: string;
  url: string;
  createdAt: string;
  updatedAt: string;
  closed: boolean;
  author: { login: string } | null;
  category: { name: string } | null;
  comments?: {
    totalCount?: number;
    nodes?: Array<{
      author: { login: string } | null;
      body: string;
      createdAt: string;
    }>;
  };
  body?: string;
  answer?: {
    author: { login: string } | null;
    body: string;
    createdAt: string;
  } | null;
}

const DISCUSSIONS_LIST_QUERY = `
query($owner: String!, $name: String!, $first: Int!) {
  repository(owner: $owner, name: $name) {
    discussions(first: $first, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes {
        number
        title
        url
        createdAt
        updatedAt
        closed
        author { login }
        category { name }
        comments { totalCount }
      }
    }
  }
}`;

const DISCUSSIONS_SEARCH_QUERY = `
query($searchQuery: String!, $first: Int!) {
  search(query: $searchQuery, type: DISCUSSION, first: $first) {
    nodes {
      ... on Discussion {
        number
        title
        url
        createdAt
        updatedAt
        closed
        author { login }
        category { name }
        comments { totalCount }
      }
    }
  }
}`;

const DISCUSSION_VIEW_QUERY = `
query($owner: String!, $name: String!, $number: Int!, $commentsFirst: Int!) {
  repository(owner: $owner, name: $name) {
    discussion(number: $number) {
      number
      title
      body
      url
      createdAt
      updatedAt
      closed
      author { login }
      category { name }
      answer {
        author { login }
        body
        createdAt
      }
      comments(first: $commentsFirst) {
        totalCount
        nodes {
          author { login }
          body
          createdAt
        }
      }
    }
  }
}`;

async function searchDiscussions(
  runner: GhRunner,
  input: z.input<typeof IssueSearchInputSchema>,
): Promise<Record<string, unknown>> {
  const mode = input.mode ?? "list";
  const limit = input.limit ?? 20;
  const maxComments = input.maxComments ?? 15;
  const resolved = await resolveRepo(runner, {
    repo: input.repo,
    cwd: input.cwd,
  });

  if (mode === "view") {
    if (!input.issueNumber) {
      throw new GhRunnerError(
        "VALIDATION_ERROR",
        "'issueNumber' is required when mode='view' for discussions.",
        "Provide the positive integer discussion number.",
      );
    }
    const viewArgs = [
      "api",
      "graphql",
      "-f",
      `query=${DISCUSSION_VIEW_QUERY}`,
      "-f",
      `owner=${resolved.owner}`,
      "-f",
      `name=${resolved.name}`,
      "-F",
      `number=${input.issueNumber}`,
      "-F",
      `commentsFirst=${Math.max(1, maxComments)}`,
    ];
    appendHostnameFlag(viewArgs, resolved.host);
    const res = await runGhJson<{
      data?: { repository?: { discussion?: DiscussionNode | null } | null };
      errors?: Array<{ message: string }>;
    }>(runner, viewArgs, { cwd: input.cwd });
    if (res.errors?.length) {
      throw new GhRunnerError(
        "COMMAND_FAILED",
        res.errors.map((e) => e.message).join("; "),
        "Verify repository permissions and discussion number.",
      );
    }
    const discussion = res.data?.repository?.discussion;
    if (!discussion) {
      throw new GhRunnerError(
        "NOT_FOUND",
        `Discussion #${input.issueNumber} not found in ${resolved.nameWithOwner}.`,
        "Verify the discussion number and repository.",
      );
    }

    const body = truncateText(discussion.body ?? "", 8_000);
    const commentNodes = discussion.comments?.nodes ?? [];
    const comments = commentNodes.slice(-maxComments).map((c) => {
      const truncatedComment = truncateText(c.body ?? "", 2_000);
      return {
        author: c.author?.login ?? "unknown",
        createdAt: c.createdAt,
        body: truncatedComment.text,
        truncated: truncatedComment.truncated,
      };
    });
    const answer = discussion.answer
      ? {
          author: discussion.answer.author?.login ?? "unknown",
          createdAt: discussion.answer.createdAt,
          ...truncateText(discussion.answer.body ?? "", 2_000),
        }
      : null;

    return {
      source: "discussions",
      mode: "view",
      number: discussion.number,
      title: discussion.title,
      closed: discussion.closed,
      category: discussion.category?.name ?? null,
      url: discussion.url,
      author: discussion.author?.login ?? "unknown",
      createdAt: discussion.createdAt,
      updatedAt: discussion.updatedAt,
      body: body.text,
      bodyTruncated: body.truncated,
      answer,
      totalComments: discussion.comments?.totalCount ?? commentNodes.length,
      returnedComments: comments.length,
      comments,
    };
  }

  const queryTerm = input.query?.trim();
  const gqlArgs = queryTerm
    ? [
        "api",
        "graphql",
        "-f",
        `query=${DISCUSSIONS_SEARCH_QUERY}`,
        "-f",
        `searchQuery=repo:${resolved.owner}/${resolved.name} ${queryTerm}`,
        "-F",
        `first=${limit}`,
      ]
    : [
        "api",
        "graphql",
        "-f",
        `query=${DISCUSSIONS_LIST_QUERY}`,
        "-f",
        `owner=${resolved.owner}`,
        "-f",
        `name=${resolved.name}`,
        "-F",
        `first=${limit}`,
      ];
  appendHostnameFlag(gqlArgs, resolved.host);

  const res = await runGhJson<{
    data?: {
      repository?: { discussions?: { nodes?: DiscussionNode[] } } | null;
      search?: { nodes?: DiscussionNode[] };
    };
    errors?: Array<{ message: string }>;
  }>(runner, gqlArgs, { cwd: input.cwd });

  if (res.errors?.length) {
    throw new GhRunnerError(
      "COMMAND_FAILED",
      res.errors.map((e) => e.message).join("; "),
      "Verify repository permissions and GraphQL discussion access.",
    );
  }

  const nodes = (
    queryTerm
      ? (res.data?.search?.nodes ?? [])
      : (res.data?.repository?.discussions?.nodes ?? [])
  ).filter((n) => typeof n?.number === "number");

  return {
    source: "discussions",
    mode: "list",
    count: nodes.length,
    discussions: nodes.map((d) => ({
      number: d.number,
      title: d.title,
      closed: d.closed,
      category: d.category?.name ?? null,
      url: d.url,
      author: d.author?.login ?? "unknown",
      commentCount: d.comments?.totalCount ?? 0,
      updatedAt: d.updatedAt,
    })),
  };
}

export async function searchIssues(
  runner: GhRunner,
  input: z.input<typeof IssueSearchInputSchema>,
): Promise<Record<string, unknown>> {
  if ((input.source ?? "issues") === "discussions") {
    return searchDiscussions(runner, input);
  }

  const mode = input.mode ?? "list";
  const maxComments = input.maxComments ?? 15;
  const state = input.state ?? "open";
  const limit = input.limit ?? 20;

  if (mode === "view") {
    if (!input.issueNumber) {
      throw new GhRunnerError(
        "VALIDATION_ERROR",
        "'issueNumber' is required when mode='view'.",
        "Provide a positive integer issueNumber.",
      );
    }
    const args = ["issue", "view", String(input.issueNumber)];
    appendRepoFlag(args, input.repo);
    args.push(
      "--json",
      "number,title,body,state,url,createdAt,updatedAt,author,labels,comments",
    );

    const issue = await runGhJson<IssueViewPayload>(runner, args, {
      cwd: input.cwd,
    });
    const body = truncateText(issue.body ?? "", 8_000);
    const totalComments = issue.comments?.length ?? 0;
    const comments = (issue.comments ?? []).slice(-maxComments).map((c) => {
      const truncatedComment = truncateText(c.body ?? "", 2_000);
      return {
        author: c.author?.login ?? "unknown",
        createdAt: c.createdAt,
        body: truncatedComment.text,
        truncated: truncatedComment.truncated,
      };
    });

    return {
      source: "issues",
      mode: "view",
      number: issue.number,
      title: issue.title,
      state: issue.state,
      url: issue.url,
      author: issue.author?.login ?? "unknown",
      labels: issue.labels.map((l) => l.name),
      createdAt: issue.createdAt,
      updatedAt: issue.updatedAt,
      body: body.text,
      bodyTruncated: body.truncated,
      totalComments,
      returnedComments: comments.length,
      comments,
    };
  }

  const args = [
    "issue",
    "list",
    "--state",
    state,
    "--limit",
    String(limit),
    "--json",
    "number,title,state,url,createdAt,updatedAt,author,labels",
  ];
  appendRepoFlag(args, input.repo);
  if (input.query?.trim()) {
    args.push("--search", input.query.trim());
  }
  for (const label of input.labels ?? []) {
    args.push("--label", label);
  }

  const issues = await runGhJson<IssueListItem[]>(runner, args, {
    cwd: input.cwd,
  });
  return {
    source: "issues",
    mode: "list",
    count: issues.length,
    issues: issues.map((item) => ({
      number: item.number,
      title: item.title,
      state: item.state,
      url: item.url,
      author: item.author?.login ?? "unknown",
      labels: item.labels.map((l) => l.name),
      updatedAt: item.updatedAt,
    })),
  };
}

export async function writeIssue(
  runner: GhRunner,
  input: z.input<typeof IssueWriteInputSchema>,
): Promise<Record<string, unknown>> {
  assertWriteAllowed("ghwf_issue_write");

  if (input.action === "create") {
    if (!input.title?.trim()) {
      throw new GhRunnerError(
        "VALIDATION_ERROR",
        "'title' is required when creating an issue.",
        "Provide a clear issue title.",
      );
    }
    const args = ["issue", "create", "--title", input.title.trim()];
    appendRepoFlag(args, input.repo);
    for (const label of input.addLabels ?? []) {
      args.push("--label", label);
    }
    for (const assignee of input.addAssignees ?? []) {
      args.push("--assignee", assignee);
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

  if (!input.issueNumber) {
    throw new GhRunnerError(
      "VALIDATION_ERROR",
      `'issueNumber' is required for action='${input.action}'.`,
      "Provide the target issue number.",
    );
  }

  if (input.action === "comment") {
    if (!input.body?.trim()) {
      throw new GhRunnerError(
        "VALIDATION_ERROR",
        "Non-empty 'body' is required for action='comment'.",
        "Provide Markdown comment text.",
      );
    }
    const args = ["issue", "comment", String(input.issueNumber)];
    appendRepoFlag(args, input.repo);
    args.push("--body-file", "-");

    const res = await runner.runGhText(args, {
      cwd: input.cwd,
      stdin: input.body,
    });
    return {
      action: "comment",
      issueNumber: input.issueNumber,
      output: res.stdout.trim() || "Comment added.",
    };
  }

  if (input.action === "close") {
    const args = ["issue", "close", String(input.issueNumber)];
    appendRepoFlag(args, input.repo);
    if (input.closeReason) {
      args.push("--reason", input.closeReason);
    }
    if (input.body?.trim()) {
      args.push("--comment", input.body.trim());
    }
    const res = await runner.runGhText(args, { cwd: input.cwd });
    return {
      action: "close",
      issueNumber: input.issueNumber,
      output: res.stdout.trim() || "Issue closed.",
    };
  }

  if (input.action === "reopen") {
    const args = ["issue", "reopen", String(input.issueNumber)];
    appendRepoFlag(args, input.repo);
    if (input.body?.trim()) {
      args.push("--comment", input.body.trim());
    }
    const res = await runner.runGhText(args, { cwd: input.cwd });
    return {
      action: "reopen",
      issueNumber: input.issueNumber,
      output: res.stdout.trim() || "Issue reopened.",
    };
  }

  if (
    input.title === undefined &&
    input.body === undefined &&
    !(input.addLabels && input.addLabels.length > 0) &&
    !(input.removeLabels && input.removeLabels.length > 0) &&
    !(input.addAssignees && input.addAssignees.length > 0) &&
    !(input.removeAssignees && input.removeAssignees.length > 0)
  ) {
    throw new GhRunnerError(
      "VALIDATION_ERROR",
      "At least one field (title, body, labels, or assignees) is required for action='update'.",
      "Provide one or more fields to update.",
    );
  }

  const args = ["issue", "edit", String(input.issueNumber)];
  appendRepoFlag(args, input.repo);
  if (input.title) {
    args.push("--title", input.title);
  }
  for (const label of input.addLabels ?? []) {
    args.push("--add-label", label);
  }
  for (const label of input.removeLabels ?? []) {
    args.push("--remove-label", label);
  }
  for (const assignee of input.addAssignees ?? []) {
    args.push("--add-assignee", assignee);
  }
  for (const assignee of input.removeAssignees ?? []) {
    args.push("--remove-assignee", assignee);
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
    issueNumber: input.issueNumber,
    output: res.stdout.trim() || "Issue updated.",
  };
}

export function registerIssueTools(server: McpServer, runner: GhRunner): void {
  server.registerTool(
    "ghwf_issue_search",
    {
      title: "Search or View GitHub Issues & Discussions",
      description:
        "Searches/lists repository issues or GraphQL discussions (mode='list') or inspects a single issue/discussion with bounded body/comments (mode='view').",
      inputSchema: IssueSearchInputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => withToolBoundary(() => searchIssues(runner, args)),
  );

  server.registerTool(
    "ghwf_issue_write",
    {
      title: "Create, Update, Comment, Close, or Reopen Issues",
      description:
        "Manages repository issues: create, update (title, labels, assignees, body), comment, close, or reopen using safe stdin Markdown piping (--body-file -). Blocked when GHWF_SECURITY_LEVEL=read_only (or GHWF_READ_ONLY=true).",
      inputSchema: IssueWriteInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      },
    },
    async (args) => withToolBoundary(() => writeIssue(runner, args)),
  );
}
