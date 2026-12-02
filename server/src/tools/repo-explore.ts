import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { GhRunner, GhRunnerError, runGhJson } from "../gh-runner.js";
import {
  appendHostnameFlag,
  appendRepoFlag,
  assertSafeCliArg,
  truncateText,
  withToolBoundary,
} from "../mcp-utils.js";
import { resolveRepo } from "../repo-resolver.js";

const MAX_REMOTE_FILE_BYTES = 256 * 1024;
const MAX_REMOTE_FILE_CHARS = 32_000;
const MAX_TEXT_MATCH_FRAGMENT_CHARS = 300;
const MAX_COMMIT_MESSAGE_CHARS = 500;

export const RepoExploreInputSchema = z.object({
  mode: z
    .enum([
      "search_code",
      "search_repos",
      "search_commits",
      "read_file",
      "list_refs",
    ])
    .describe(
      "Operation: 'search_code', 'search_repos', 'search_commits', 'read_file' (file or directory on any repo/ref), or 'list_refs' (branches/tags).",
    ),
  repo: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Repository in 'owner/repo' format (optional inside a git workspace for read_file/list_refs; filters repo for search_code/search_commits).",
    ),
  cwd: z
    .string()
    .min(1)
    .optional()
    .describe("Workspace directory for resolving current repository."),
  query: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Search query (required for search_code; optional if qualifiers like owner/language/topic are provided for search_repos/search_commits).",
    ),
  owner: z
    .string()
    .min(1)
    .optional()
    .describe("Filter search results by repository owner."),
  language: z
    .string()
    .min(1)
    .optional()
    .describe("Filter by programming language (search_code / search_repos)."),
  extension: z
    .string()
    .min(1)
    .optional()
    .describe("Filter by file extension (search_code)."),
  filename: z
    .string()
    .min(1)
    .optional()
    .describe("Filter by filename (search_code)."),
  author: z
    .string()
    .min(1)
    .optional()
    .describe("Filter by commit author (search_commits)."),
  topic: z
    .string()
    .min(1)
    .optional()
    .describe("Filter repositories by topic (search_repos)."),
  sort: z
    .enum([
      "best-match",
      "stars",
      "forks",
      "updated",
      "author-date",
      "committer-date",
    ])
    .optional()
    .describe("Sort order for search_repos or search_commits."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(20)
    .describe("Maximum results to return (default 20, max 50)."),
  path: z
    .string()
    .optional()
    .describe(
      "Repository-relative file or directory path (for mode='read_file'; omit or '' for repo root).",
    ),
  ref: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Branch name, tag, or commit SHA (for mode='read_file'; defaults to repository default branch).",
    ),
  startLine: z
    .number()
    .int()
    .min(1)
    .default(1)
    .describe("1-based starting line for file pagination (mode='read_file')."),
  maxLines: z
    .number()
    .int()
    .min(10)
    .max(1000)
    .default(300)
    .describe("Maximum lines to return per call (mode='read_file')."),
  refType: z
    .enum(["branches", "tags", "all"])
    .default("branches")
    .describe("Reference type to list (for mode='list_refs')."),
});

interface SearchCodeItem {
  path: string;
  sha: string;
  url: string;
  repository?: { nameWithOwner?: string; url?: string };
  textMatches?: Array<{ fragment?: string }>;
}

interface SearchRepoItem {
  fullName?: string;
  name?: string;
  owner?: { login?: string };
  description?: string | null;
  url?: string;
  language?: string | null;
  stargazersCount?: number;
  forksCount?: number;
  isArchived?: boolean;
  isPrivate?: boolean;
  defaultBranch?: string;
  updatedAt?: string;
}

interface SearchCommitItem {
  sha: string;
  url: string;
  repository?: { nameWithOwner?: string };
  author?: { login?: string } | null;
  commit?: {
    message?: string;
    author?: { name?: string; date?: string };
  };
}

interface GitHubContentEntry {
  type: "file" | "dir" | "symlink" | "submodule";
  name: string;
  path: string;
  sha: string;
  size: number;
  url?: string;
  html_url?: string;
  encoding?: string;
  content?: string;
  target?: string;
}

interface GitHubBranchOrTag {
  name: string;
  commit?: { sha?: string };
  protected?: boolean;
}

function encodeRepoPath(rawPath: string): string {
  const cleaned = rawPath.trim().replace(/^\/+/, "").replace(/\/+$/, "");
  if (!cleaned) {
    return "";
  }
  return cleaned
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

async function runSearchCode(
  runner: GhRunner,
  input: z.input<typeof RepoExploreInputSchema>,
): Promise<Record<string, unknown>> {
  const query = input.query?.trim();
  if (!query) {
    throw new GhRunnerError(
      "VALIDATION_ERROR",
      "'query' is required for mode='search_code'.",
      "Provide a non-empty search query string.",
    );
  }

  const limit = input.limit ?? 20;
  const args = [
    "search",
    "code",
    query,
    "--limit",
    String(limit),
    "--json",
    "path,repository,sha,textMatches,url",
  ];
  appendRepoFlag(args, input.repo);
  if (input.owner?.trim()) {
    args.push("--owner", assertSafeCliArg(input.owner, "owner"));
  }
  if (input.language?.trim()) {
    args.push("--language", assertSafeCliArg(input.language, "language"));
  }
  if (input.extension?.trim()) {
    args.push("--extension", assertSafeCliArg(input.extension, "extension"));
  }
  if (input.filename?.trim()) {
    args.push("--filename", assertSafeCliArg(input.filename, "filename"));
  }

  const items = await runGhJson<SearchCodeItem[]>(runner, args, {
    cwd: input.cwd,
  });

  return {
    mode: "search_code",
    query,
    count: items.length,
    results: items.map((item) => ({
      repository: item.repository?.nameWithOwner ?? "unknown",
      path: item.path,
      sha: item.sha,
      url: item.url,
      matches: (item.textMatches ?? [])
        .slice(0, 3)
        .map(
          (m) =>
            truncateText(m.fragment ?? "", MAX_TEXT_MATCH_FRAGMENT_CHARS).text,
        ),
    })),
  };
}

async function runSearchRepos(
  runner: GhRunner,
  input: z.input<typeof RepoExploreInputSchema>,
): Promise<Record<string, unknown>> {
  const query = input.query?.trim();
  if (
    !query &&
    !input.owner?.trim() &&
    !input.language?.trim() &&
    !input.topic?.trim()
  ) {
    throw new GhRunnerError(
      "VALIDATION_ERROR",
      "Provide 'query' or at least one filter ('owner', 'language', 'topic') for mode='search_repos'.",
      "Specify a search query or repository filter.",
    );
  }

  const limit = input.limit ?? 20;
  const args = ["search", "repos"];
  if (query) {
    args.push(query);
  }
  args.push(
    "--limit",
    String(limit),
    "--json",
    "fullName,name,owner,description,url,language,stargazersCount,forksCount,isArchived,isPrivate,defaultBranch,updatedAt",
  );
  if (input.owner?.trim()) {
    args.push("--owner", assertSafeCliArg(input.owner, "owner"));
  }
  if (input.language?.trim()) {
    args.push("--language", assertSafeCliArg(input.language, "language"));
  }
  if (input.topic?.trim()) {
    args.push("--topic", assertSafeCliArg(input.topic, "topic"));
  }
  if (input.sort && ["stars", "forks", "updated"].includes(input.sort)) {
    args.push("--sort", input.sort);
  }

  const items = await runGhJson<SearchRepoItem[]>(runner, args, {
    cwd: input.cwd,
  });

  return {
    mode: "search_repos",
    ...(query ? { query } : {}),
    count: items.length,
    results: items.map((item) => ({
      fullName:
        item.fullName ??
        (item.owner?.login && item.name
          ? `${item.owner.login}/${item.name}`
          : "unknown"),
      description: item.description
        ? truncateText(item.description, 240).text
        : null,
      url: item.url ?? null,
      language: item.language ?? null,
      stars: item.stargazersCount ?? 0,
      forks: item.forksCount ?? 0,
      isArchived: item.isArchived ?? false,
      isPrivate: item.isPrivate ?? false,
      defaultBranch: item.defaultBranch ?? null,
      updatedAt: item.updatedAt ?? null,
    })),
  };
}

async function runSearchCommits(
  runner: GhRunner,
  input: z.input<typeof RepoExploreInputSchema>,
): Promise<Record<string, unknown>> {
  const query = input.query?.trim();
  if (
    !query &&
    !input.repo?.trim() &&
    !input.owner?.trim() &&
    !input.author?.trim()
  ) {
    throw new GhRunnerError(
      "VALIDATION_ERROR",
      "Provide 'query' or at least one filter ('repo', 'owner', 'author') for mode='search_commits'.",
      "Specify a commit search query or filter.",
    );
  }

  const limit = input.limit ?? 20;
  const args = ["search", "commits"];
  if (query) {
    args.push(query);
  }
  args.push(
    "--limit",
    String(limit),
    "--json",
    "author,commit,repository,sha,url",
  );
  appendRepoFlag(args, input.repo);
  if (input.owner?.trim()) {
    args.push("--owner", assertSafeCliArg(input.owner, "owner"));
  }
  if (input.author?.trim()) {
    args.push("--author", assertSafeCliArg(input.author, "author"));
  }
  if (input.sort && ["author-date", "committer-date"].includes(input.sort)) {
    args.push("--sort", input.sort);
  }

  const items = await runGhJson<SearchCommitItem[]>(runner, args, {
    cwd: input.cwd,
  });

  return {
    mode: "search_commits",
    ...(query ? { query } : {}),
    count: items.length,
    results: items.map((item) => ({
      repository: item.repository?.nameWithOwner ?? "unknown",
      sha: item.sha,
      author: item.author?.login ?? item.commit?.author?.name ?? "unknown",
      date: item.commit?.author?.date ?? null,
      message: truncateText(
        item.commit?.message ?? "",
        MAX_COMMIT_MESSAGE_CHARS,
      ).text,
      url: item.url,
    })),
  };
}

async function runReadRemoteFile(
  runner: GhRunner,
  input: z.input<typeof RepoExploreInputSchema>,
): Promise<Record<string, unknown>> {
  const resolved = await resolveRepo(runner, {
    repo: input.repo,
    cwd: input.cwd,
  });
  const encodedPath = encodeRepoPath(input.path ?? "");
  const refSuffix = input.ref?.trim()
    ? `?ref=${encodeURIComponent(assertSafeCliArg(input.ref, "ref"))}`
    : "";
  const endpoint = encodedPath
    ? `/repos/${resolved.owner}/${resolved.name}/contents/${encodedPath}${refSuffix}`
    : `/repos/${resolved.owner}/${resolved.name}/contents${refSuffix}`;

  const args = ["api", endpoint];
  appendHostnameFlag(args, resolved.host);

  const data = await runGhJson<GitHubContentEntry | GitHubContentEntry[]>(
    runner,
    args,
    { cwd: input.cwd },
  );

  if (Array.isArray(data)) {
    const limit = input.limit ?? 20;
    return {
      mode: "read_file",
      kind: "directory",
      repository: resolved.nameWithOwner,
      path: encodedPath ? input.path?.trim() : "/",
      ...(input.ref?.trim() ? { ref: input.ref.trim() } : {}),
      totalEntries: data.length,
      entries: data.slice(0, limit).map((entry) => ({
        name: entry.name,
        type: entry.type,
        path: entry.path,
        size: entry.size,
      })),
      truncated: data.length > limit,
    };
  }

  if (data.type !== "file") {
    return {
      mode: "read_file",
      kind: data.type,
      repository: resolved.nameWithOwner,
      path: data.path,
      sha: data.sha,
      size: data.size,
      ...(data.target ? { target: data.target } : {}),
      url: data.html_url ?? data.url ?? null,
    };
  }

  if (data.size > MAX_REMOTE_FILE_BYTES) {
    throw new GhRunnerError(
      "VALIDATION_ERROR",
      `Remote file '${data.path}' is ${data.size} bytes, exceeding the ${MAX_REMOTE_FILE_BYTES}-byte limit.`,
      "Inspect a smaller file or fetch raw content selectively.",
    );
  }

  if (data.encoding !== "base64" || typeof data.content !== "string") {
    throw new GhRunnerError(
      "COMMAND_FAILED",
      `Unsupported content encoding '${String(data.encoding ?? "none")}' for '${data.path}'.`,
      "Use ghwf_api_readonly for non-base64 blobs.",
    );
  }

  const buf = Buffer.from(data.content.replace(/\s+/g, ""), "base64");
  if (buf.includes(0)) {
    throw new GhRunnerError(
      "VALIDATION_ERROR",
      `Remote file '${data.path}' appears to be binary (contains NUL bytes).`,
      "Only UTF-8 text files can be read with mode='read_file'.",
    );
  }

  const decoded = buf.toString("utf8");
  const allLines = decoded.split(/\r?\n/);
  const startLine = input.startLine ?? 1;
  const maxLines = input.maxLines ?? 300;
  const startIdx = startLine - 1;
  const slice = allLines.slice(startIdx, startIdx + maxLines);
  const nextStartLine = startIdx + slice.length + 1;
  const hasMoreLines = startIdx + slice.length < allLines.length;
  const bounded = truncateText(slice.join("\n"), MAX_REMOTE_FILE_CHARS);

  return {
    mode: "read_file",
    kind: "file",
    repository: resolved.nameWithOwner,
    path: data.path,
    ...(input.ref?.trim() ? { ref: input.ref.trim() } : {}),
    sha: data.sha,
    size: data.size,
    url: data.html_url ?? data.url ?? null,
    startLine,
    returnedLines: slice.length,
    totalLines: allLines.length,
    hasMore: hasMoreLines,
    ...(hasMoreLines ? { nextStartLine } : {}),
    ...(bounded.truncated ? { contentTruncated: true } : {}),
    content: bounded.text,
  };
}

async function fetchRefList(
  runner: GhRunner,
  host: string | undefined,
  owner: string,
  name: string,
  kind: "branches" | "tags",
  limit: number,
  cwd?: string,
): Promise<Array<{ name: string; sha: string | null; protected?: boolean }>> {
  const args = ["api", `/repos/${owner}/${name}/${kind}?per_page=${limit}`];
  appendHostnameFlag(args, host);
  const items = await runGhJson<GitHubBranchOrTag[]>(runner, args, { cwd });
  return items.slice(0, limit).map((item) => ({
    name: item.name,
    sha: item.commit?.sha ?? null,
    ...(typeof item.protected === "boolean"
      ? { protected: item.protected }
      : {}),
  }));
}

async function runListRefs(
  runner: GhRunner,
  input: z.input<typeof RepoExploreInputSchema>,
): Promise<Record<string, unknown>> {
  const resolved = await resolveRepo(runner, {
    repo: input.repo,
    cwd: input.cwd,
  });
  const refType = input.refType ?? "branches";
  const limit = input.limit ?? 20;

  const result: Record<string, unknown> = {
    mode: "list_refs",
    repository: resolved.nameWithOwner,
    refType,
  };

  if (refType === "branches" || refType === "all") {
    result.branches = await fetchRefList(
      runner,
      resolved.host,
      resolved.owner,
      resolved.name,
      "branches",
      limit,
      input.cwd,
    );
  }
  if (refType === "tags" || refType === "all") {
    result.tags = await fetchRefList(
      runner,
      resolved.host,
      resolved.owner,
      resolved.name,
      "tags",
      limit,
      input.cwd,
    );
  }

  return result;
}

export async function exploreRepo(
  runner: GhRunner,
  input: z.input<typeof RepoExploreInputSchema>,
): Promise<Record<string, unknown>> {
  switch (input.mode) {
    case "search_code":
      return runSearchCode(runner, input);
    case "search_repos":
      return runSearchRepos(runner, input);
    case "search_commits":
      return runSearchCommits(runner, input);
    case "read_file":
      return runReadRemoteFile(runner, input);
    case "list_refs":
      return runListRefs(runner, input);
  }
}

export function registerRepoExploreTools(
  server: McpServer,
  runner: GhRunner,
): void {
  server.registerTool(
    "ghwf_repo_explore",
    {
      title: "Search GitHub & Read Remote Repository Files or Refs",
      description:
        "Read-only GitHub exploration: search code (mode='search_code'), repositories (mode='search_repos'), or commits (mode='search_commits'), read a remote file or directory at any ref (mode='read_file'), or list branches and tags (mode='list_refs').",
      inputSchema: RepoExploreInputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => withToolBoundary(() => exploreRepo(runner, args)),
  );
}
