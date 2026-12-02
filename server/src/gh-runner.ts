import { spawn } from "node:child_process";
import { statSync } from "node:fs";

export type GhErrorCode =
  | "GH_NOT_INSTALLED"
  | "GIT_NOT_INSTALLED"
  | "AUTH_REQUIRED"
  | "NOT_FOUND"
  | "RATE_LIMITED"
  | "TIMEOUT"
  | "READ_ONLY_BLOCKED"
  | "VALIDATION_ERROR"
  | "OUTPUT_TOO_LARGE"
  | "COMMAND_FAILED";

export interface CommandResult<T extends string | Buffer = string> {
  stdout: T;
  stderr: string;
  exitCode: number;
}

export interface RunOptions {
  cwd?: string;
  stdin?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
}

export interface GhRunner {
  runGhText(
    args: readonly string[],
    options?: RunOptions,
  ): Promise<CommandResult<string>>;
  runGhBuffer(
    args: readonly string[],
    options?: RunOptions,
  ): Promise<CommandResult<Buffer>>;
  runGitText(
    args: readonly string[],
    options?: RunOptions,
  ): Promise<CommandResult<string>>;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const DEFAULT_MAX_TEXT_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_BUFFER_BYTES = 50 * 1024 * 1024;

export class GhRunnerError extends Error {
  public readonly code: GhErrorCode;
  public readonly remediation: string;
  public readonly exitCode?: number;
  public readonly stderr?: string;

  constructor(
    code: GhErrorCode,
    message: string,
    remediation: string,
    details?: { exitCode?: number; stderr?: string },
  ) {
    super(message);
    this.name = "GhRunnerError";
    this.code = code;
    this.remediation = remediation;
    this.exitCode = details?.exitCode;
    this.stderr = details?.stderr;
  }
}

export function getDefaultTimeoutMs(): number {
  const raw = process.env.GHWF_TIMEOUT_MS;
  if (!raw) {
    return DEFAULT_TIMEOUT_MS;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1_000) {
    return DEFAULT_TIMEOUT_MS;
  }
  return Math.min(parsed, MAX_TIMEOUT_MS);
}

export type SecurityLevel = "read_only" | "force_ask" | "ask" | "allow";

const VALID_SECURITY_LEVELS = new Set<SecurityLevel>([
  "read_only",
  "force_ask",
  "ask",
  "allow",
]);

/**
 * Resolves the active GHWF_SECURITY_LEVEL from environment variables.
 * Preserves backward compatibility with GHWF_READ_ONLY; invalid values fail safe to 'read_only'.
 */
export function getSecurityLevel(): SecurityLevel {
  const legacyReadOnly = process.env.GHWF_READ_ONLY?.trim().toLowerCase();
  if (legacyReadOnly === "true") {
    return "read_only";
  }

  const rawLevel = process.env.GHWF_SECURITY_LEVEL?.trim().toLowerCase();
  if (rawLevel) {
    return VALID_SECURITY_LEVELS.has(rawLevel as SecurityLevel)
      ? (rawLevel as SecurityLevel)
      : "read_only";
  }

  if (legacyReadOnly === "false") {
    return "ask";
  }

  return "force_ask";
}

export function isReadOnlyMode(): boolean {
  return getSecurityLevel() === "read_only";
}

export function assertWriteAllowed(toolName: string): void {
  if (isReadOnlyMode()) {
    throw new GhRunnerError(
      "READ_ONLY_BLOCKED",
      `Write operation '${toolName}' is blocked because GHWF_SECURITY_LEVEL is set to "read_only" (or GHWF_READ_ONLY="true").`,
      'Set GHWF_SECURITY_LEVEL="force_ask" (or "ask" / "allow") in mcp_config.json if you want to allow GitHub mutations.',
    );
  }
}

export function buildHeadlessEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return {
    ...baseEnv,
    GH_PROMPT_DISABLED: "1",
    GH_PAGER: "cat",
    PAGER: "cat",
    NO_COLOR: "1",
    CLICOLOR: "0",
    CLICOLOR_FORCE: "0",
    GIT_TERMINAL_PROMPT: "0",
  };
}

export function classifyCommandError(
  binary: "gh" | "git",
  stderr: string,
  exitCode: number,
): GhRunnerError {
  const normalized = stderr.trim();
  const lower = normalized.toLowerCase();

  if (
    lower.includes("not logged into any github") ||
    lower.includes(
      "to get started with github cli, please run:  gh auth login",
    ) ||
    lower.includes("authentication failed") ||
    lower.includes("http 401") ||
    lower.includes("bad credentials")
  ) {
    return new GhRunnerError(
      "AUTH_REQUIRED",
      normalized || "GitHub CLI authentication is required.",
      "Run `gh auth login` in your terminal or provide a valid `GH_TOKEN`.",
      { exitCode, stderr: normalized },
    );
  }

  if (
    lower.includes("api rate limit exceeded") ||
    lower.includes("secondary rate limit") ||
    lower.includes("http 429")
  ) {
    return new GhRunnerError(
      "RATE_LIMITED",
      normalized || "GitHub API rate limit exceeded.",
      "Wait for the rate-limit reset window or reduce query scope/pagination.",
      { exitCode, stderr: normalized },
    );
  }

  if (
    lower.includes("no pull requests found") ||
    lower.includes("could not resolve to a") ||
    lower.includes("http 404") ||
    lower.includes("http 410") ||
    lower.includes("not found")
  ) {
    return new GhRunnerError(
      "NOT_FOUND",
      normalized ||
        `Requested GitHub resource was not found (${binary} exit ${exitCode}).`,
      "Verify the repository slug (`owner/repo`), PR/issue/run number, and your access permissions.",
      { exitCode, stderr: normalized },
    );
  }

  return new GhRunnerError(
    "COMMAND_FAILED",
    normalized || `${binary} exited with status ${exitCode}.`,
    `Verify your ${binary} arguments and local repository state.`,
    { exitCode, stderr: normalized },
  );
}

function validateWorkingDirectory(cwd?: string): void {
  if (cwd === undefined) {
    return;
  }
  try {
    const stats = statSync(cwd);
    if (!stats.isDirectory()) {
      throw new GhRunnerError(
        "VALIDATION_ERROR",
        `Working directory '${cwd}' is not a directory.`,
        "Provide a valid directory path for 'cwd'.",
      );
    }
  } catch (err) {
    if (err instanceof GhRunnerError) {
      throw err;
    }
    const message = err instanceof Error ? err.message : String(err);
    throw new GhRunnerError(
      "VALIDATION_ERROR",
      `Working directory '${cwd}' is invalid or inaccessible: ${message}`,
      "Verify that the 'cwd' path exists and is accessible.",
    );
  }
}

function executeBinary(
  binary: "gh" | "git",
  args: readonly string[],
  options: RunOptions,
  defaultMaxBytes: number,
): Promise<CommandResult<Buffer>> {
  validateWorkingDirectory(options.cwd);
  const timeoutMs = options.timeoutMs ?? getDefaultTimeoutMs();
  const maxBytes = options.maxOutputBytes ?? defaultMaxBytes;

  return new Promise((resolve, reject) => {
    const child = spawn(binary, [...args], {
      cwd: options.cwd,
      env: buildHeadlessEnv(),
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutLength = 0;
    let stderrLength = 0;
    let settled = false;
    let timedOut = false;
    let exited = false;
    let killTimer: NodeJS.Timeout | undefined;

    const clearTimers = (): void => {
      clearTimeout(timer);
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
    };

    const finishReject = (err: GhRunnerError): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimers();
      reject(err);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => {
        // child.killed only means SIGTERM was sent, not that the process exited.
        if (!exited) {
          child.kill("SIGKILL");
        }
      }, 1_500);
      killTimer.unref();
    }, timeoutMs);

    child.on("exit", () => {
      exited = true;
    });

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutLength += chunk.length;
      if (stdoutLength > maxBytes) {
        child.kill("SIGKILL");
        finishReject(
          new GhRunnerError(
            "OUTPUT_TOO_LARGE",
            `${binary} output exceeded maximum allowed buffer (${maxBytes} bytes).`,
            "Narrow the query with filters, file paths, or pagination limits.",
          ),
        );
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderrLength += chunk.length;
      if (stderrLength <= 256 * 1024) {
        stderrChunks.push(chunk);
      }
    });

    child.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") {
        const errorCode =
          binary === "gh" ? "GH_NOT_INSTALLED" : "GIT_NOT_INSTALLED";
        finishReject(
          new GhRunnerError(
            errorCode,
            `Required binary '${binary}' was not found in PATH.`,
            binary === "gh"
              ? "Install GitHub CLI (`brew install gh` or https://cli.github.com/) and run `gh auth login`."
              : "Install Git and ensure `git` is available in PATH.",
          ),
        );
        return;
      }
      finishReject(
        new GhRunnerError(
          "COMMAND_FAILED",
          `Failed to spawn '${binary}': ${err.message}`,
          `Check permissions and PATH for '${binary}'.`,
        ),
      );
    });

    child.on("close", (code) => {
      exited = true;
      if (settled) {
        return;
      }
      settled = true;
      clearTimers();

      const stderrText = Buffer.concat(stderrChunks).toString("utf8");
      if (timedOut) {
        reject(
          new GhRunnerError(
            "TIMEOUT",
            `${binary} command timed out after ${timeoutMs}ms.`,
            "Increase GHWF_TIMEOUT_MS or narrow the request scope.",
            { exitCode: code ?? -1, stderr: stderrText.trim() },
          ),
        );
        return;
      }

      const exitCode = code ?? 1;
      if (exitCode !== 0) {
        reject(classifyCommandError(binary, stderrText, exitCode));
        return;
      }

      resolve({
        stdout: Buffer.concat(stdoutChunks),
        stderr: stderrText,
        exitCode,
      });
    });

    child.stdin.on("error", (err: NodeJS.ErrnoException) => {
      // Ignore EPIPE / ERR_STREAM_DESTROYED when child exits before consuming stdin;
      // the 'close' or 'error' event on child surfaces the actual failure.
      if (err.code !== "EPIPE" && err.code !== "ERR_STREAM_DESTROYED") {
        finishReject(
          new GhRunnerError(
            "COMMAND_FAILED",
            `Failed to write stdin to '${binary}': ${err.message}`,
            `Verify '${binary}' is installed and accepting input.`,
          ),
        );
      }
    });

    if (options.stdin !== undefined) {
      child.stdin.write(options.stdin, "utf8");
    }
    child.stdin.end();
  });
}

export function createGhRunner(): GhRunner {
  return {
    async runGhText(args, options = {}) {
      const result = await executeBinary(
        "gh",
        args,
        options,
        DEFAULT_MAX_TEXT_BYTES,
      );
      return {
        stdout: result.stdout.toString("utf8"),
        stderr: result.stderr,
        exitCode: result.exitCode,
      };
    },
    async runGhBuffer(args, options = {}) {
      return executeBinary("gh", args, options, DEFAULT_MAX_BUFFER_BYTES);
    },
    async runGitText(args, options = {}) {
      const result = await executeBinary(
        "git",
        args,
        options,
        DEFAULT_MAX_TEXT_BYTES,
      );
      return {
        stdout: result.stdout.toString("utf8"),
        stderr: result.stderr,
        exitCode: result.exitCode,
      };
    },
  };
}

export async function runGhJson<T>(
  runner: GhRunner,
  args: readonly string[],
  options?: RunOptions,
): Promise<T> {
  const result = await runner.runGhText(args, options);
  const trimmed = result.stdout.trim();
  if (!trimmed) {
    throw new GhRunnerError(
      "COMMAND_FAILED",
      `Expected JSON output from 'gh ${args[0] ?? ""}' but received empty stdout.`,
      "Verify the target resource exists and the gh CLI version supports --json for this command.",
    );
  }
  try {
    return JSON.parse(trimmed) as T;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new GhRunnerError(
      "COMMAND_FAILED",
      `Failed to parse JSON output from gh: ${message}`,
      "Inspect the command arguments or upgrade gh CLI.",
      { stderr: trimmed.slice(0, 500) },
    );
  }
}
