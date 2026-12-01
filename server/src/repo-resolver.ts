import { GhRunner, GhRunnerError, runGhJson } from "./gh-runner.js";

export interface ResolvedRepo {
  owner: string;
  name: string;
  nameWithOwner: string;
  url?: string;
}

const OWNER_REPO_REGEX =
  /^(?:([a-zA-Z0-9.-]+)\/)?([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+)$/;

export function parseOwnerRepo(slug: string): {
  owner: string;
  name: string;
  nameWithOwner: string;
} {
  const trimmed = slug.trim().replace(/\.git$/, "");
  const match = OWNER_REPO_REGEX.exec(trimmed);
  if (!match || !match[2] || !match[3]) {
    throw new GhRunnerError(
      "VALIDATION_ERROR",
      `Invalid repository identifier '${slug}'.`,
      "Provide repository in 'owner/repo' or 'host/owner/repo' format.",
    );
  }
  const owner = match[2];
  const name = match[3];
  return {
    owner,
    name,
    nameWithOwner: match[1]
      ? `${match[1]}/${owner}/${name}`
      : `${owner}/${name}`,
  };
}

export function parseOwnerRepoFromUrl(
  url: string,
): { owner: string; name: string } | null {
  const match = /^https?:\/\/[^/]+\/([^/]+)\/([^/]+)(?:\/|$)/i.exec(url.trim());
  if (!match || !match[1] || !match[2]) {
    return null;
  }
  return { owner: match[1], name: match[2] };
}

export async function resolveRepo(
  runner: GhRunner,
  options: { repo?: string; cwd?: string },
): Promise<ResolvedRepo> {
  if (options.repo && options.repo.trim().length > 0) {
    const parsed = parseOwnerRepo(options.repo);
    return parsed;
  }

  const args = ["repo", "view"];
  if (options.repo && options.repo.trim().length > 0) {
    args.push(options.repo.trim());
  }
  args.push("--json", "nameWithOwner,url");
  const info = await runGhJson<{ nameWithOwner: string; url?: string }>(
    runner,
    args,
    {
      cwd: options.cwd,
    },
  );

  const parsed = parseOwnerRepo(info.nameWithOwner);
  return {
    ...parsed,
    url: info.url,
  };
}
