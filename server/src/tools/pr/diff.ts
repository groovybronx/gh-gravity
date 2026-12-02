import * as z from "zod";
import { GhRunner, runGhJson } from "../../gh-runner.js";
import { appendRepoFlag, assertSafeCliArg } from "../../mcp-utils.js";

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

export const PrDiffInputSchema = z.object({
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
