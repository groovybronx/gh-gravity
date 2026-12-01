import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { createGhRunner } from "./gh-runner.js";
import { registerApiTools } from "./tools/api.js";
import { registerCiTools } from "./tools/ci.js";
import { registerIssueTools } from "./tools/issues.js";
import { registerPrTools } from "./tools/pr.js";
import { registerRepoTools } from "./tools/repo.js";
import { registerSecurityTools } from "./tools/security.js";

export function createGhGravityServer(): McpServer {
  const server = new McpServer({
    name: "gh-gravity",
    version: "0.1.0",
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
