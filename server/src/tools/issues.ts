import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { GhRunner, GhRunnerError, runGhJson } from "../gh-runner.js";
import { appendRepoFlag, withToolBoundary } from "../mcp-utils.js";

const IssueSearchInputSchema = z.object({
  mode: z
    .enum(["list", "view"])
    .default("list")
    .describe("'list' searches/lists issues; 'view' fetches a specific issue."),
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
    .describe("Issue state filter (for mode='list')."),
  labels: z
    .array(z.string().min(1))
    .optional()
    .describe("Filter by labels (for mode='list')."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(20)
    .describe("Maximum issues to return (for mode='list')."),
  issueNumber: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Issue number (required for mode='view')."),
  maxComments: z
    .number()
    .int()
    .min(0)
    .max(50)
    .default(15)
    .describe("Maximum comments to return in mode='view'."),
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

function truncateText(
  text: string,
  maxChars: number,
): { text: string; truncated: boolean } {
  if (text.length <= maxChars) {
    return { text, truncated: false };
  }
  return {
    text: `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`,
    truncated: true,
  };
}

export async function searchIssues(
  runner: GhRunner,
  input: z.infer<typeof IssueSearchInputSchema>,
): Promise<Record<string, unknown>> {
  if (input.mode === "view") {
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
    const comments = (issue.comments ?? [])
      .slice(-input.maxComments)
      .map((c) => {
        const truncatedComment = truncateText(c.body ?? "", 2_000);
        return {
          author: c.author?.login ?? "unknown",
          createdAt: c.createdAt,
          body: truncatedComment.text,
          truncated: truncatedComment.truncated,
        };
      });

    return {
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
    input.state,
    "--limit",
    String(input.limit),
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

export function registerIssueTools(server: McpServer, runner: GhRunner): void {
  server.registerTool(
    "ghwf_issue_search",
    {
      title: "Search or View GitHub Issues",
      description:
        "Searches repository issues with compact projections (mode='list') or inspects a single issue with bounded body/comments (mode='view').",
      inputSchema: IssueSearchInputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => withToolBoundary(() => searchIssues(runner, args)),
  );
}
