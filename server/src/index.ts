import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { createGhRunner } from "./gh-runner.js";
import { registerApiTools } from "./tools/api.js";
import { registerCiTools } from "./tools/ci.js";
import { registerIssueTools } from "./tools/issues.js";
import { registerPrTools } from "./tools/pr.js";
import { registerRepoTools } from "./tools/repo.js";
import { registerSecurityTools } from "./tools/security.js";

function readServerVersion(): string {
  const currentDir =
    typeof __dirname === "string"
      ? __dirname
      : dirname(fileURLToPath(import.meta.url));
  const packageJsonPath = resolve(currentDir, "../package.json");
  const raw = readFileSync(packageJsonPath, "utf8");
  const parsed = JSON.parse(raw) as { version?: unknown };
  if (typeof parsed.version !== "string" || parsed.version.length === 0) {
    throw new Error(`Missing valid "version" in ${packageJsonPath}`);
  }
  return parsed.version;
}

export function createGhGravityServer(): McpServer {
  const server = new McpServer({
    name: "gh-gravity",
    version: readServerVersion(),
  });

  const runner = createGhRunner();
  registerRepoTools(server, runner);
  registerPrTools(server, runner);
  registerCiTools(server, runner);
  registerIssueTools(server, runner);
  registerSecurityTools(server, runner);
  registerApiTools(server, runner);

  return server;
}

async function main(): Promise<void> {
  const server = createGhGravityServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((error: unknown) => {
  const message =
    error instanceof Error ? (error.stack ?? error.message) : String(error);
  process.stderr.write(`[gh-gravity] Fatal MCP server error: ${message}\n`);
  process.exit(1);
});
