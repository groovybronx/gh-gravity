import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import {
  GhRunner,
  GhRunnerError,
  isReadOnlyMode,
  runGhJson,
} from "../gh-runner.js";
import { withToolBoundary } from "../mcp-utils.js";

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

  const authRes = await runner.runGhText(["auth", "status"], {
    cwd: effectiveCwd,
  });
  const authSummary = (authRes.stderr || authRes.stdout)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.toLowerCase().includes("token:"))
    .slice(0, 8);

  let repository: GhRepoView | null = null;
  let repositoryError: string | undefined;
  if (input.repo || git.isGitRepo) {
    const repoArgs = ["repo", "view"];
    if (input.repo && input.repo.trim().length > 0) {
      repoArgs.push(input.repo.trim());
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
  if (git.isGitRepo && !input.repo) {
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

  return {
    readOnlyMode: isReadOnlyMode(),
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
        "Auto-detects the active git root, branch, remotes, authenticated gh account, GitHub repository slug (owner/repo), fork parent, and current-branch pull request.",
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
