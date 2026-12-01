import { describe, expect, it, vi } from "vitest";
import type { GhRunner } from "../gh-runner.js";
import { runReadonlyApi } from "../tools/api.js";

function createMockRunner(stdout: string): GhRunner {
  return {
    runGhText: vi.fn().mockResolvedValue({
      stdout,
      stderr: "",
      exitCode: 0,
    }),
    runGitText: vi.fn(),
  };
}

describe("ghwf_api_readonly", () => {
  it("returns body: null and preview when REST JSON output is truncated", async () => {
    const payload = JSON.stringify({ items: [{ name: "a".repeat(200) }] });
    const runner = createMockRunner(payload);

    const res = await runReadonlyApi(runner, {
      kind: "rest",
      endpoint: "/repos/acme/demo/issues",
      paginate: false,
      maxBytes: 100,
    });

    expect(res).toMatchObject({
      kind: "rest",
      endpoint: "/repos/acme/demo/issues",
      truncated: true,
      totalBytes: Buffer.byteLength(payload, "utf8"),
      body: null,
    });
    expect(typeof res.preview).toBe("string");
    expect(Buffer.byteLength(res.preview as string, "utf8")).toBe(100);
  });

  it("returns data: null and preview when GraphQL output is truncated", async () => {
    const payload = JSON.stringify({ viewer: { login: "a".repeat(200) } });
    const runner = createMockRunner(payload);

    const res = await runReadonlyApi(runner, {
      kind: "graphql",
      query: "query { viewer { login } }",
      paginate: false,
      maxBytes: 100,
    });

    expect(res).toMatchObject({
      kind: "graphql",
      truncated: true,
      data: null,
    });
    expect(typeof res.preview).toBe("string");
    expect(Buffer.byteLength(res.preview as string, "utf8")).toBe(100);
  });
});
