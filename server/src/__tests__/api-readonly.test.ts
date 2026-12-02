import { describe, expect, it, vi } from "vitest";
import { GhRunnerError, type GhRunner } from "../gh-runner.js";
import { sliceUtf8Safe } from "../mcp-utils.js";
import {
  assertReadOnlyGraphQl,
  runReadonlyApi,
  validateRestEndpoint,
} from "../tools/api.js";

function createMockRunner(stdout: string): GhRunner {
  return {
    runGhText: vi.fn().mockResolvedValue({
      stdout,
      stderr: "",
      exitCode: 0,
    }),
    runGhBuffer: vi.fn(),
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

  it("blocks GraphQL mutation bypasses (# in string, comma separator) while allowing field aliases", () => {
    expect(() =>
      assertReadOnlyGraphQl(
        'query { node(id: "a#") { id } }\nmutation { addComment(input:{subjectId:"x",body:"y"}) { clientMutationId } }',
      ),
    ).toThrowError(GhRunnerError);

    expect(() =>
      assertReadOnlyGraphQl("query { viewer { login } },mutation { x }"),
    ).toThrowError(GhRunnerError);

    expect(() =>
      assertReadOnlyGraphQl("query { viewer { mutation: login } }"),
    ).not.toThrow();

    expect(() =>
      assertReadOnlyGraphQl(
        'query { node(id: """a\\"""still-inside""") { id } } mutation { x }',
      ),
    ).toThrowError(GhRunnerError);

    // Regression test for CodeQL js/redos on unterminated `"""\a\a...` inputs
    const start = Date.now();
    const pathological = `"""${"\\a".repeat(25_000)}`;
    expect(() => assertReadOnlyGraphQl(pathological)).not.toThrow();
    expect(Date.now() - start).toBeLessThan(200);
  });

  it("rejects protocol-relative // and encoded traversal in REST endpoints and slices UTF-8 safely", () => {
    expect(() => validateRestEndpoint("//evil.com/repos")).toThrowError(
      GhRunnerError,
    );
    expect(() => validateRestEndpoint("/repos/%2e%2e/secret")).toThrowError(
      GhRunnerError,
    );

    const buf = Buffer.from("abc🚀def", "utf8"); // 🚀 is 4 bytes (bytes 3..6)
    const sliced = sliceUtf8Safe(buf, 5);
    expect(sliced).toBe("abc");
    expect(sliced).not.toContain("\uFFFD");
  });
});
