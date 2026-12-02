import { GhRunnerError } from "./gh-runner.js";
import { parseOwnerRepo } from "./repo-resolver.js";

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

/**
 * Validates a positional CLI argument to prevent flag injection (leading `-`) and NUL bytes.
 */
export function assertSafeCliArg(value: string, fieldName: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new GhRunnerError(
      "VALIDATION_ERROR",
      `'${fieldName}' must not be empty.`,
      `Provide a valid non-empty value for '${fieldName}'.`,
    );
  }
  if (trimmed.startsWith("-")) {
    throw new GhRunnerError(
      "VALIDATION_ERROR",
      `Invalid '${fieldName}' value '${trimmed}': leading '-' is not allowed.`,
      `Provide a valid '${fieldName}' identifier (not a CLI flag).`,
    );
  }
  if (trimmed.includes("\0")) {
    throw new GhRunnerError(
      "VALIDATION_ERROR",
      `Invalid '${fieldName}' value: NUL bytes are not allowed.`,
      `Provide a clean '${fieldName}' value.`,
    );
  }
  return trimmed;
}

export function appendRepoFlag(args: string[], repo?: string): string[] {
  if (repo && repo.trim().length > 0) {
    const parsed = parseOwnerRepo(repo);
    args.push("-R", parsed.nameWithOwner);
  }
  return args;
}

export function appendHostnameFlag(args: string[], host?: string): string[] {
  const trimmed = host?.trim().toLowerCase();
  if (trimmed && trimmed !== "github.com") {
    args.push("--hostname", trimmed);
  }
  return args;
}

export function truncateText(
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

/**
 * Slices a UTF-8 buffer to at most `maxBytes` without splitting a multi-byte character.
 */
export function sliceUtf8Safe(buf: Buffer, maxBytes: number): string {
  if (buf.byteLength <= maxBytes) {
    return buf.toString("utf8");
  }
  let end = maxBytes;
  // Back up over any trailing UTF-8 continuation bytes (10xxxxxx), then check the lead byte.
  let continuationCount = 0;
  while (end > 0 && continuationCount < 3 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
    continuationCount += 1;
  }
  return buf.subarray(0, end).toString("utf8");
}
