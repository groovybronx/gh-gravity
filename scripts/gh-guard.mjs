import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=.*$/;
const WRAPPER_COMMANDS = new Set(["env", "command", "nohup", "time", "sudo"]);

/**
 * Tokenizes a shell command line into segments split by unquoted command separators
 * (`;`, `&&`, `||`, `|`, `\n`), preserving quoted strings safely.
 */
export function splitShellSegments(commandLine) {
  const segments = [];
  let current = [];
  let token = "";
  let quote = null;
  let escaped = false;

  const pushToken = () => {
    if (token.length > 0) {
      current.push(token);
      token = "";
    }
  };

  const pushSegment = () => {
    pushToken();
    if (current.length > 0) {
      segments.push(current);
      current = [];
    }
  };

  for (let i = 0; i < commandLine.length; i += 1) {
    const ch = commandLine[i];
    const next = commandLine[i + 1];

    if (escaped) {
      token += ch;
      escaped = false;
      continue;
    }

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        token += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        quote = null;
      } else {
        token += ch;
      }
      continue;
    }

    if (ch === "\\") {
      escaped = true;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }

    if (ch === ";" || ch === "\n") {
      pushSegment();
      continue;
    }

    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
      pushSegment();
      i += 1;
      continue;
    }

    if (ch === "|") {
      pushSegment();
      continue;
    }

    if (/\s/.test(ch)) {
      pushToken();
      continue;
    }

    token += ch;
  }

  pushSegment();
  return segments;
}

function extractGhSubtokens(segment) {
  let idx = 0;
  while (idx < segment.length) {
    const tok = segment[idx];
    if (ENV_ASSIGNMENT_RE.test(tok) || WRAPPER_COMMANDS.has(tok)) {
      idx += 1;
      continue;
    }
    break;
  }

  const binary = segment[idx];
  if (!binary) {
    return null;
  }
  const baseName = binary.split("/").pop();
  if (baseName !== "gh") {
    return null;
  }
  return segment.slice(idx + 1);
}

const DESTRUCTIVE_PAIRS = new Set([
  "repo delete",
  "release delete",
  "secret delete",
  "variable delete",
  "ssh-key delete",
  "gpg-key delete",
  "issue delete",
  "auth logout",
  "auth token",
]);

const WRITE_PAIRS = new Set([
  "pr create",
  "pr merge",
  "pr close",
  "pr reopen",
  "pr edit",
  "pr ready",
  "pr review",
  "pr comment",
  "issue create",
  "issue close",
  "issue reopen",
  "issue edit",
  "issue comment",
  "release create",
  "release edit",
  "repo create",
  "repo edit",
  "repo fork",
  "run rerun",
  "run cancel",
  "workflow run",
  "workflow enable",
  "workflow disable",
]);

/**
 * Extracts nested command substitutions (`$(...)` and backticks) outside single quotes.
 */
export function extractSubshellCommands(commandLine) {
  const nested = [];
  let quote = null;
  let escaped = false;

  for (let i = 0; i < commandLine.length; i += 1) {
    const ch = commandLine[i];
    const next = commandLine[i + 1];

    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === '"' && quote === '"') {
      quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }

    if (ch === "$" && next === "(") {
      let depth = 1;
      let innerQuote = null;
      let innerEscaped = false;
      let j = i + 2;
      while (j < commandLine.length && depth > 0) {
        const c = commandLine[j];
        if (innerEscaped) {
          innerEscaped = false;
        } else if (innerQuote === "'") {
          if (c === "'") innerQuote = null;
        } else if (c === "\\") {
          innerEscaped = true;
        } else if (c === "'" || c === '"') {
          innerQuote = innerQuote === c ? null : c;
        } else if (!innerQuote) {
          if (c === "(") depth += 1;
          else if (c === ")") depth -= 1;
        }
        j += 1;
      }
      if (depth === 0) {
        const body = commandLine.slice(i + 2, j - 1);
        nested.push(body, ...extractSubshellCommands(body));
        i = j - 1;
      }
      continue;
    }

    if (ch === "`") {
      let j = i + 1;
      let innerEscaped = false;
      while (j < commandLine.length) {
        const c = commandLine[j];
        if (innerEscaped) {
          innerEscaped = false;
        } else if (c === "\\") {
          innerEscaped = true;
        } else if (c === "`") {
          break;
        }
        j += 1;
      }
      if (j < commandLine.length) {
        const body = commandLine.slice(i + 1, j);
        nested.push(body, ...extractSubshellCommands(body));
        i = j;
      }
    }
  }

  return nested;
}

/**
 * Evaluates a `run_command` CommandLine and returns a PreToolUse hook decision.
 */
export function evaluateRunCommand(commandLine) {
  if (typeof commandLine !== "string" || commandLine.trim().length === 0) {
    return { decision: "allow" };
  }

  const allCommands = [commandLine, ...extractSubshellCommands(commandLine)];
  const segments = allCommands.flatMap((cmd) => splitShellSegments(cmd));
  let askReason = null;

  for (const segment of segments) {
    const ghArgs = extractGhSubtokens(segment);
    if (!ghArgs) {
      continue;
    }

    const positional = ghArgs.filter((arg) => !arg.startsWith("-"));
    const primary = positional[0] ?? "";
    const secondary = positional[1] ?? "";
    const pair = `${primary} ${secondary}`.trim();

    if (DESTRUCTIVE_PAIRS.has(pair)) {
      return {
        decision: "deny",
        reason: `Blocked '${`gh ${pair}`}' for safety (destructive action or token exposure). Run it manually in your own terminal if needed.`,
      };
    }

    if (
      pair === "run view" &&
      ghArgs.some((arg) => arg === "--log" || arg === "--log-failed")
    ) {
      return {
        decision: "deny",
        reason:
          "Blocked raw 'gh run view --log/--log-failed' due to Go's 64 KiB silent line-truncation bug and potential hangs. Use the ghwf_ci_logs MCP tool (mode='fetch_failed_logs') instead.",
      };
    }

    if (primary === "api") {
      const methodIdx = ghArgs.findIndex(
        (arg) => arg === "-X" || arg === "--method",
      );
      const explicitMethod =
        methodIdx !== -1 ? (ghArgs[methodIdx + 1] ?? "").toUpperCase() : "";
      const inlineMethod = ghArgs
        .find((arg) => arg.startsWith("--method=") || arg.startsWith("-X"))
        ?.replace(/^(--method=|-X)/, "")
        .toUpperCase();
      const method = explicitMethod || inlineMethod;

      if (method && method !== "GET") {
        askReason = `Raw 'gh api -X ${method}' mutation detected. Prefer ghwf_pr_review_action or ghwf_pr_write when applicable, or confirm this mutation.`;
      } else if (
        secondary !== "graphql" &&
        ghArgs.some(
          (arg) =>
            arg === "-f" ||
            arg === "-F" ||
            arg === "--field" ||
            arg === "--raw-field",
        )
      ) {
        askReason =
          "Raw 'gh api' call with field parameters defaults to POST in gh CLI. Confirm before mutating GitHub state, or use ghwf_api_readonly for GET requests.";
      }
      continue;
    }

    if (WRITE_PAIRS.has(pair)) {
      askReason = `Raw 'gh ${pair}' mutation detected outside ghwf_* MCP tools. Prefer ghwf_pr_write / ghwf_pr_review_action, or confirm before executing.`;
      continue;
    }

    if (
      pair === "auth login" ||
      ghArgs.some((arg) => arg === "--web" || arg === "-w")
    ) {
      askReason =
        "Interactive or browser-opening gh CLI command detected. Confirm before launching an interactive flow.";
    }
  }

  if (askReason) {
    return {
      decision: "ask",
      reason: askReason,
    };
  }

  return { decision: "allow" };
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  const raw = await readStdin();
  if (!raw.trim()) {
    process.stdout.write(JSON.stringify({ decision: "allow" }));
    return;
  }

  const payload = JSON.parse(raw);
  const toolName = payload?.toolCall?.name;
  const commandLine = payload?.toolCall?.args?.CommandLine;

  if (toolName !== "run_command") {
    process.stdout.write(JSON.stringify({ decision: "allow" }));
    return;
  }

  const result = evaluateRunCommand(commandLine);
  process.stdout.write(JSON.stringify(result));
}

function resolveRealPath(targetPath) {
  try {
    return realpathSync(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  resolveRealPath(fileURLToPath(import.meta.url)) ===
    resolveRealPath(process.argv[1]);
if (isEntrypoint) {
  main().catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stdout.write(
      JSON.stringify({
        decision: "ask",
        reason: `gh-command-guard encountered a parse error (${message}); please verify the command manually.`,
      }),
    );
  });
}
