import * as z from "zod";
import {
  assertWriteAllowed,
  GhRunner,
  GhRunnerError,
} from "../../gh-runner.js";
import { appendRepoFlag, assertSafeCliArg } from "../../mcp-utils.js";

export const PrWriteInputSchema = z.object({
  action: z.enum([
    "create",
    "update",
    "close",
    "reopen",
    "ready",
    "convert_to_draft",
    "merge",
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
      "PR number, URL, or branch (required for update/close/reopen/ready/convert_to_draft/merge if not on PR branch).",
    ),
  title: z.string().min(1).optional().describe("Pull request title."),
  body: z
    .string()
    .optional()
    .describe(
      "Pull request description or closing/merge comment (passed safely via stdin where supported).",
    ),
  base: z
    .string()
    .min(1)
    .optional()
    .describe("Target base branch (for 'create' or 'update')."),
  head: z
    .string()
    .min(1)
    .optional()
    .describe("Source head branch (for 'create')."),
  draft: z.boolean().optional().describe("Create PR as draft (for 'create')."),
  addLabels: z.array(z.string().min(1)).optional().describe("Labels to add."),
  removeLabels: z
    .array(z.string().min(1))
    .optional()
    .describe("Labels to remove (for 'update')."),
  mergeMethod: z
    .enum(["merge", "squash", "rebase"])
    .default("merge")
    .describe("Merge strategy for action='merge'."),
  deleteBranch: z
    .boolean()
    .optional()
    .describe("Delete branch on close or merge."),
  autoMerge: z
    .boolean()
    .optional()
    .describe("Enable auto-merge when checks pass (for action='merge')."),
  subject: z
    .string()
    .min(1)
    .optional()
    .describe("Custom merge commit subject (for action='merge')."),
});

export async function writePullRequest(
  runner: GhRunner,
  input: z.input<typeof PrWriteInputSchema>,
): Promise<Record<string, unknown>> {
  assertWriteAllowed("ghwf_pr_write");

  if (input.action === "create") {
    if (!input.title?.trim()) {
      throw new GhRunnerError(
        "VALIDATION_ERROR",
        "'title' is required when creating a pull request.",
        "Provide a clear PR title.",
      );
    }
    const args = ["pr", "create", "--title", input.title.trim()];
    appendRepoFlag(args, input.repo);
    if (input.base) {
      args.push("--base", input.base);
    }
    if (input.head) {
      args.push("--head", input.head);
    }
    if (input.draft) {
      args.push("--draft");
    }
    for (const label of input.addLabels ?? []) {
      args.push("--label", label);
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

  if (input.action === "close") {
    const args = ["pr", "close"];
    if (input.pr) {
      args.push(assertSafeCliArg(input.pr, "pr"));
    }
    appendRepoFlag(args, input.repo);
    if (input.deleteBranch) {
      args.push("--delete-branch");
    }
    if (input.body?.trim()) {
      args.push("--comment", input.body.trim());
    }
    const res = await runner.runGhText(args, { cwd: input.cwd });
    return {
      action: "close",
      output: res.stdout.trim() || "Pull request closed.",
    };
  }

  if (input.action === "reopen") {
    const args = ["pr", "reopen"];
    if (input.pr) {
      args.push(assertSafeCliArg(input.pr, "pr"));
    }
    appendRepoFlag(args, input.repo);
    if (input.body?.trim()) {
      args.push("--comment", input.body.trim());
    }
    const res = await runner.runGhText(args, { cwd: input.cwd });
    return {
      action: "reopen",
      output: res.stdout.trim() || "Pull request reopened.",
    };
  }

  if (input.action === "ready" || input.action === "convert_to_draft") {
    const args = ["pr", "ready"];
    if (input.pr) {
      args.push(assertSafeCliArg(input.pr, "pr"));
    }
    appendRepoFlag(args, input.repo);
    if (input.action === "convert_to_draft") {
      args.push("--undo");
    }
    const res = await runner.runGhText(args, { cwd: input.cwd });
    return {
      action: input.action,
      output:
        res.stdout.trim() ||
        (input.action === "ready"
          ? "Pull request marked ready for review."
          : "Pull request converted to draft."),
    };
  }

  if (input.action === "merge") {
    const args = ["pr", "merge"];
    if (input.pr) {
      args.push(assertSafeCliArg(input.pr, "pr"));
    }
    appendRepoFlag(args, input.repo);
    const mergeMethod = input.mergeMethod ?? "merge";
    const methodFlagMap: Record<"merge" | "squash" | "rebase", string> = {
      merge: "--merge",
      squash: "--squash",
      rebase: "--rebase",
    };
    args.push(methodFlagMap[mergeMethod]);
    if (input.deleteBranch) {
      args.push("--delete-branch");
    }
    if (input.autoMerge) {
      args.push("--auto");
    }
    if (input.subject?.trim()) {
      args.push("--subject", input.subject.trim());
    }
    if (input.body !== undefined && input.body.length > 0) {
      args.push("--body-file", "-");
    }
    const res = await runner.runGhText(args, {
      cwd: input.cwd,
      stdin: input.body && input.body.length > 0 ? input.body : undefined,
    });
    return {
      action: "merge",
      mergeMethod,
      output: res.stdout.trim() || "Pull request merged.",
    };
  }

  if (
    input.title === undefined &&
    input.base === undefined &&
    input.body === undefined &&
    !(input.addLabels && input.addLabels.length > 0) &&
    !(input.removeLabels && input.removeLabels.length > 0)
  ) {
    throw new GhRunnerError(
      "VALIDATION_ERROR",
      "At least one field (title, base, body, or labels) is required for action='update'.",
      "Provide one or more fields to update.",
    );
  }

  const args = ["pr", "edit"];
  if (input.pr) {
    args.push(assertSafeCliArg(input.pr, "pr"));
  }
  appendRepoFlag(args, input.repo);
  if (input.title) {
    args.push("--title", input.title);
  }
  if (input.base) {
    args.push("--base", input.base);
  }
  for (const label of input.addLabels ?? []) {
    args.push("--add-label", label);
  }
  for (const label of input.removeLabels ?? []) {
    args.push("--remove-label", label);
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
    output: res.stdout.trim() || "Pull request updated.",
  };
}
