import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import {
  getSecurityLevel,
  GhRunner,
  GhRunnerError,
  isReadOnlyMode,
  runGhJson,
} from "../gh-runner.js";
import { withToolBoundary } from "../mcp-utils.js";
import { extractHostFromRemoteUrl, parseOwnerRepo } from "../repo-resolver.js";

const RepoContextInputSchema = z.object({
  cwd: z
    .string()
    .min(1)
    .optional()
    .describe("Local workspace directory to inspect (defaults to server cwd)."),
  repo: z
    .string()
    .min(1)
    .optional()
    .describe("Optional explicit repository in 'owner/repo' format."),
});

interface GitStatusSnapshot {
  isGitRepo: boolean;
  rootDir?: string;
  branch?: string;
  originUrl?: string;
  upstreamUrl?: string;
  note?: string;
}

interface GhRepoView {
  nameWithOwner: string;
  url: string;
  isFork: boolean;
  defaultBranchRef?: { name: string } | null;
  parent?: { nameWithOwner: string; url: string } | null;
}

interface GhPrSummary {
  number: number;
  url: string;
  state: string;
  title: string;
  isDraft: boolean;
  headRefName: string;
  baseRefName: string;
}

export interface AuthAccountSummary {
  host: string;
  login: string;
  active: boolean;
}

/**
 * Parses `gh auth status` output into structured host/login/active records without tokens.
 */
export function parseAuthAccounts(authOutput: string): AuthAccountSummary[] {
  const accounts: AuthAccountSummary[] = [];
  let currentHost = "github.com";

  for (const rawLine of authOutput.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.toLowerCase().includes("token:")) {
      continue;
    }
    if (/^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(line)) {
      currentHost = line.toLowerCase();
      continue;
    }
    const loggedInMatch = /Logged in to ([^\s]+) account ([^\s(]+)/i.exec(line);
    if (loggedInMatch?.[1] && loggedInMatch[2]) {
      currentHost = loggedInMatch[1].toLowerCase();
      accounts.push({
        host: currentHost,
        login: loggedInMatch[2],
        active: true,
      });
      continue;
    }
    const activeMatch = /^-\s*Active account:\s*(true|false)/i.exec(line);
    if (activeMatch?.[1] && accounts.length > 0) {
      const last = accounts[accounts.length - 1];
      if (last) {
        last.active = activeMatch[1].toLowerCase() === "true";
      }
    }
  }

  return accounts;
}

async function inspectGitWorkspace(
  runner: GhRunner,
  cwd?: string,
): Promise<GitStatusSnapshot> {
  try {
    const rootRes = await runner.runGitText(["rev-parse", "--show-toplevel"], {
      cwd,
    });
    const rootDir = rootRes.stdout.trim();

    let branch = "";
    try {
      const branchRes = await runner.runGitText(["branch", "--show-current"], {
        cwd: rootDir,
      });
      branch = branchRes.stdout.trim();
    } catch {
      branch = "(detached)";
    }

    let originUrl: string | undefined;
    try {
      const originRes = await runner.runGitText(
        ["remote", "get-url", "origin"],
        { cwd: rootDir },
      );
      originUrl = originRes.stdout.trim() || undefined;
    } catch {
      originUrl = undefined;
    }

    let upstreamUrl: string | undefined;
    try {
      const upstreamRes = await runner.runGitText(
        ["remote", "get-url", "upstream"],
        { cwd: rootDir },
      );
      upstreamUrl = upstreamRes.stdout.trim() || undefined;
    } catch {
      upstreamUrl = undefined;
    }

    return {
      isGitRepo: true,
      rootDir,
      branch: branch || "(detached)",
      originUrl,
      upstreamUrl,
    };
  } catch (err) {
    if (err instanceof GhRunnerError && err.code === "COMMAND_FAILED") {
      return {
        isGitRepo: false,
        note: err.message,
      };
    }
    throw err;
  }
}

export async function getRepoContext(
  runner: GhRunner,
  input: z.infer<typeof RepoContextInputSchema>,
): Promise<Record<string, unknown>> {
  const git = await inspectGitWorkspace(runner, input.cwd);
  const effectiveCwd = git.rootDir ?? input.cwd;

  let authenticated = true;
  let authError: string | undefined;
  let authSummary: string[] = [];
  let accounts: AuthAccountSummary[] = [];
  try {
    const authRes = await runner.runGhText(["auth", "status"], {
      cwd: effectiveCwd,
    });
    const authRaw = authRes.stderr || authRes.stdout;
    authSummary = authRaw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(
        (line) => line.length > 0 && !line.toLowerCase().includes("token:"),
      )
      .slice(0, 12);
    accounts = parseAuthAccounts(authRaw);
  } catch (err) {
    if (
      err instanceof GhRunnerError &&
      (err.code === "AUTH_REQUIRED" || err.code === "COMMAND_FAILED")
    ) {
      authenticated = false;
      authError = err.message;
    } else {
      throw err;
    }
  }

  let repository: GhRepoView | null = null;
  let repositoryError: string | undefined;
  if (authenticated && (input.repo || git.isGitRepo)) {
    const repoArgs = ["repo", "view"];
    if (input.repo && input.repo.trim().length > 0) {
      repoArgs.push(parseOwnerRepo(input.repo).nameWithOwner);
    }
    repoArgs.push("--json", "nameWithOwner,url,isFork,defaultBranchRef,parent");
    try {
      repository = await runGhJson<GhRepoView>(runner, repoArgs, {
        cwd: effectiveCwd,
      });
    } catch (err) {
      if (err instanceof GhRunnerError && err.code === "NOT_FOUND") {
        repositoryError = err.message;
      } else {
        throw err;
      }
    }
  }

  let currentBranchPr: GhPrSummary | null = null;
  let prStatusNote: string | undefined;
  if (authenticated && git.isGitRepo && !input.repo) {
    try {
      currentBranchPr = await runGhJson<GhPrSummary>(
        runner,
        [
          "pr",
          "view",
          "--json",
          "number,url,state,title,isDraft,headRefName,baseRefName",
        ],
        { cwd: effectiveCwd },
      );
    } catch (err) {
      if (err instanceof GhRunnerError && err.code === "NOT_FOUND") {
        prStatusNote = "No pull request found for the current branch.";
      } else {
        throw err;
      }
    }
  }

  const explicitHost = input.repo ? parseOwnerRepo(input.repo).host : undefined;
  const hostname =
    explicitHost ??
    extractHostFromRemoteUrl(repository?.url ?? "") ??
    extractHostFromRemoteUrl(git.originUrl ?? "") ??
    extractHostFromRemoteUrl(git.upstreamUrl ?? "") ??
    accounts.find((a) => a.active)?.host ??
    accounts[0]?.host ??
    "github.com";

  return {
    securityLevel: getSecurityLevel(),
    readOnlyMode: isReadOnlyMode(),
    authenticated,
    ...(authError ? { authError } : {}),
    hostname,
    accounts,
    git,
    authSummary,
    repository,
    ...(repositoryError ? { repositoryError } : {}),
    currentBranchPr,
    ...(prStatusNote ? { prStatusNote } : {}),
  };
}

export function registerRepoTools(server: McpServer, runner: GhRunner): void {
  server.registerTool(
    "ghwf_repo_context",
    {
      title: "Resolve GitHub Repository Context",
      description:
        "Auto-detects the active git root, branch, remotes, GitHub/Enterprise hostname, authenticated gh accounts, repository slug (owner/repo), fork parent, and current-branch pull request.",
      inputSchema: RepoContextInputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => withToolBoundary(() => getRepoContext(runner, args)),
  );
}
