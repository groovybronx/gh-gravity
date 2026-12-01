import { GhRunnerError } from "./gh-runner.js";

export interface McpToolResult {
  [key: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

export function toolSuccess(payload: unknown): McpToolResult {
  const text =
    typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
  return {
    content: [{ type: "text", text }],
  };
}

export function toolFailure(error: unknown): McpToolResult {
  if (error instanceof GhRunnerError) {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              error: error.code,
              message: error.message,
              remediation: error.remediation,
              ...(error.exitCode !== undefined
                ? { exitCode: error.exitCode }
                : {}),
            },
            null,
            2,
          ),
        },
      ],
      isError: true,
    };
  }

  const message = error instanceof Error ? error.message : String(error);
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(
          {
            error: "INTERNAL_ERROR",
            message,
          },
          null,
          2,
        ),
      },
    ],
    isError: true,
  };
}

export async function withToolBoundary(
  fn: () => Promise<unknown>,
): Promise<McpToolResult> {
  try {
    const result = await fn();
    return toolSuccess(result);
  } catch (error) {
    return toolFailure(error);
  }
}

export function stripAnsi(input: string): string {
  // Matches CSI, OSC, and single-character ESC sequences without corrupting UTF-8 text.
  // eslint-disable-next-line no-control-regex
  return input.replace(
    /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-Z\\-_])/g,
    "",
  );
}

export function appendRepoFlag(args: string[], repo?: string): string[] {
  if (repo && repo.trim().length > 0) {
    args.push("-R", repo.trim());
  }
  return args;
}
