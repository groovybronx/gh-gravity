import JSZip from "jszip";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GhRunnerError, type GhRunner } from "../gh-runner.js";
import {
  extractFailedLogsFromZip,
  runCiAction,
  runCiLogs,
} from "../tools/ci.js";

describe("ghwf_ci_logs raw ZIP extraction", () => {
  const originalReadOnly = process.env.GHWF_READ_ONLY;

  afterEach(() => {
    if (originalReadOnly === undefined) {
      delete process.env.GHWF_READ_ONLY;
    } else {
      process.env.GHWF_READ_ONLY = originalReadOnly;
    }
  });
  it("preserves lines larger than 100 KiB without Go bufio.Scanner 64 KiB truncation and strips ANSI", async () => {
    const zip = new JSZip();
    const hugeSingleLine = `2026-12-01T05:00:00Z ${"X".repeat(110_000)}`;
    const trailingFailure = [
      "\u001b[31mFAIL\u001b[0m src/__tests__/auth.test.ts",
      "AssertionError: expected 200 to equal 401",
      "Error: Process completed with exit code 1.",
    ].join("\n");

    zip.file("test-suite/1_Setup.txt", "Setting up Node.js...\nDone.\n");
    zip.file(
      "test-suite/2_Run unit tests.txt",
      `${hugeSingleLine}\n${trailingFailure}\n`,
    );

    const zipBuffer = await zip.generateAsync({ type: "nodebuffer" });
    const segments = await extractFailedLogsFromZip(
      zipBuffer,
      [
        {
          id: 42,
          name: "test-suite",
          status: "completed",
          conclusion: "failure",
          steps: [
            {
              number: 1,
              name: "Setup",
              status: "completed",
              conclusion: "success",
            },
            {
              number: 2,
              name: "Run unit tests",
              status: "completed",
              conclusion: "failure",
            },
          ],
        },
      ],
      { tailLines: 50 },
    );

    expect(segments).toHaveLength(1);
    const seg = segments[0]!;
    expect(seg.entryName).toBe("test-suite/2_Run unit tests.txt");
    expect(seg.maxLineLengthBytes).toBeGreaterThan(100_000);
    expect(seg.excerpt).toContain("FAIL src/__tests__/auth.test.ts");
    expect(seg.excerpt).toContain("AssertionError: expected 200 to equal 401");
    expect(seg.excerpt).not.toContain("\u001b[31m");
  });

  it("downloads raw ZIP archive via gh api when mode='fetch_failed_logs'", async () => {
    const zip = new JSZip();
    zip.file("build/3_Build.txt", "line1\nerror TS2322: Type mismatch\n");
    const zipBuffer = await zip.generateAsync({ type: "nodebuffer" });

    const runGhText = vi.fn(async (args: readonly string[]) => {
      if (args[0] === "api" && args[1]?.includes("/jobs")) {
        return {
          stdout: JSON.stringify([
            {
              total_count: 1,
              jobs: [
                {
                  id: 101,
                  name: "build",
                  status: "completed",
                  conclusion: "failure",
                  steps: [
                    {
                      number: 3,
                      name: "Build",
                      status: "completed",
                      conclusion: "failure",
                    },
                  ],
                },
              ],
            },
          ]),
          stderr: "",
          exitCode: 0,
        };
      }
      throw new Error(`Unexpected runGhText call: ${args.join(" ")}`);
    });

    const runGhBuffer = vi.fn(async () => ({
      stdout: zipBuffer,
      stderr: "",
      exitCode: 0,
    }));

    const runner: GhRunner = {
      runGhText,
      runGhBuffer,
      runGitText: vi.fn(),
    };

    const result = await runCiLogs(runner, {
      mode: "fetch_failed_logs",
      repo: "octocat/hello-world",
      runId: 999,
      limit: 10,
      tailLines: 100,
    });

    expect(runGhBuffer).toHaveBeenCalledWith(
      ["api", "/repos/octocat/hello-world/actions/runs/999/logs"],
      { cwd: undefined },
    );
    expect(result.extractionMethod).toBe("raw_zip_api_bypassing_64kib_scanner");
    expect(result.logSegmentsCount).toBe(1);
  });

  it("ignores nested */system.txt files so top-level job logs are extracted cleanly", async () => {
    const zip = new JSZip();
    zip.file("0_Lint node-latest.txt", "Lint passed\n");
    zip.file("Lint node-latest/system.txt", "Runner metadata\n");
    zip.file(
      "11_Test unit, node-24, ubuntu-latest.txt",
      "Running tests...\nError: expect(locator).toHaveCount(1) failed\nExit status 1\n",
    );
    zip.file(
      "Test unit, node-24, ubuntu-latest/system.txt",
      "Runner provisioning info\n",
    );

    const zipBuffer = await zip.generateAsync({ type: "nodebuffer" });
    const failedJobs = [
      {
        id: 142382971139,
        name: "Test: unit, node-24, ubuntu-latest",
        status: "completed",
        conclusion: "failure",
        steps: [
          {
            number: 8,
            name: "Test",
            status: "completed",
            conclusion: "failure",
          },
        ],
      },
    ];

    const segments = await extractFailedLogsFromZip(zipBuffer, failedJobs, {
      tailLines: 50,
    });
    expect(segments).toHaveLength(1);
    expect(segments[0]?.entryName).toBe(
      "11_Test unit, node-24, ubuntu-latest.txt",
    );
    expect(segments[0]?.excerpt).toContain("toHaveCount(1) failed");

    // Also match jobNameFilter even when punctuation (e.g. ':') was stripped from ZIP filenames
    const filteredSegments = await extractFailedLogsFromZip(
      zipBuffer,
      failedJobs,
      {
        jobNameFilter: "Test: unit, node-24, ubuntu-latest",
        tailLines: 50,
      },
    );
    expect(filteredSegments).toHaveLength(1);
    expect(filteredSegments[0]?.entryName).toBe(
      "11_Test unit, node-24, ubuntu-latest.txt",
    );
  });

  it("handles mixed ZIPs where one job has nested steps and another only has top-level log + system.txt", async () => {
    const zip = new JSZip();
    zip.file("0_Build.txt", "Top-level summary of Build\n");
    zip.file("Build/3_Compile.txt", "error TS2304: Cannot find name Foo\n");
    zip.file("1_Unit Test.txt", "FAIL tests/app.test.ts\n");
    zip.file("Unit Test/system.txt", "Runner setup\n");

    const zipBuffer = await zip.generateAsync({ type: "nodebuffer" });
    const segments = await extractFailedLogsFromZip(
      zipBuffer,
      [
        {
          id: 1,
          name: "Build",
          status: "completed",
          conclusion: "failure",
          steps: [
            {
              number: 3,
              name: "Compile",
              status: "completed",
              conclusion: "failure",
            },
          ],
        },
        {
          id: 2,
          name: "Unit Test",
          status: "completed",
          conclusion: "failure",
          steps: [
            {
              number: 4,
              name: "Vitest",
              status: "completed",
              conclusion: "failure",
            },
          ],
        },
      ],
      { tailLines: 50 },
    );

    expect(segments.map((s) => s.entryName)).toEqual([
      "Build/3_Compile.txt",
      "1_Unit Test.txt",
    ]);
  });

  it("focuses on error marker windows when focusErrors=true on long logs", async () => {
    const zip = new JSZip();
    const prefix = Array.from({ length: 120 }, (_, i) => `setup line ${i}`);
    const failure = [
      "FAIL test/auth.test.ts",
      "AssertionError: expected 401 to equal 200",
    ];
    const middleCleanup = Array.from(
      { length: 220 },
      (_, i) => `cleanup line ${i}`,
    );
    const ending = ["##[error]Process completed with exit code 1."];
    zip.file(
      "0_CI.txt",
      [...prefix, ...failure, ...middleCleanup, ...ending].join("\n"),
    );

    const zipBuffer = await zip.generateAsync({ type: "nodebuffer" });
    const segments = await extractFailedLogsFromZip(
      zipBuffer,
      [
        {
          id: 9,
          name: "CI",
          status: "completed",
          conclusion: "failure",
          steps: [],
        },
      ],
      { tailLines: 50, focusErrors: true },
    );

    expect(segments).toHaveLength(1);
    const excerpt = segments[0]?.excerpt ?? "";
    expect(excerpt).toContain("FAIL test/auth.test.ts");
    expect(excerpt).toContain("AssertionError: expected 401 to equal 200");
    expect(excerpt).toContain("skipped");
    expect(excerpt).toContain("Process completed with exit code 1.");
  });

  it("lists workflows and executes write actions under ghwf_ci_action with GHWF_READ_ONLY gating", async () => {
    const runGhText = vi.fn(async (args: readonly string[]) => {
      if (args[0] === "workflow" && args[1] === "list") {
        return {
          stdout: JSON.stringify([
            {
              id: 1,
              name: "CI",
              path: ".github/workflows/ci.yml",
              state: "active",
            },
          ]),
          stderr: "",
          exitCode: 0,
        };
      }
      return { stdout: "Triggered\n", stderr: "", exitCode: 0 };
    });
    const runner: GhRunner = {
      runGhText,
      runGhBuffer: vi.fn(),
      runGitText: vi.fn(),
    };

    const wf = await runCiLogs(runner, {
      mode: "list_workflows",
      repo: "acme/demo",
      limit: 10,
    });
    expect(wf.count).toBe(1);

    process.env.GHWF_READ_ONLY = "true";
    await expect(
      runCiAction(runner, { action: "rerun_failed", runId: 123 }),
    ).rejects.toThrowError(GhRunnerError);

    process.env.GHWF_READ_ONLY = "false";
    await runCiAction(runner, {
      action: "rerun_failed",
      repo: "acme/demo",
      runId: 123,
    });
    expect(runGhText).toHaveBeenCalledWith(
      ["run", "rerun", "123", "--failed", "-R", "acme/demo"],
      { cwd: undefined },
    );

    await runCiAction(runner, {
      action: "dispatch_workflow",
      repo: "acme/demo",
      workflow: "ci.yml",
      ref: "main",
      inputs: { env: "staging" },
    });
    expect(runGhText).toHaveBeenCalledWith(
      [
        "workflow",
        "run",
        "ci.yml",
        "-R",
        "acme/demo",
        "--ref",
        "main",
        "--json",
      ],
      { cwd: undefined, stdin: '{"env":"staging"}' },
    );
  });

  it("rejects ZIP archives exceeding the maximum entry count", async () => {
    const zip = new JSZip();
    for (let i = 0; i < 501; i += 1) {
      zip.file(`job_${i}.txt`, "ok\n");
    }
    const zipBuffer = await zip.generateAsync({ type: "nodebuffer" });

    await expect(
      extractFailedLogsFromZip(zipBuffer, [], { tailLines: 50 }),
    ).rejects.toMatchObject({ code: "OUTPUT_TOO_LARGE" });
  });

  it("rejects oversized ZIP entries without full decompression", async () => {
    const zip = new JSZip();
    zip.file("huge.txt", Buffer.alloc(21 * 1024 * 1024, "a"));
    const zipBuffer = await zip.generateAsync({
      type: "nodebuffer",
      compression: "DEFLATE",
    });

    await expect(
      extractFailedLogsFromZip(zipBuffer, [], { tailLines: 50 }),
    ).rejects.toMatchObject({ code: "OUTPUT_TOO_LARGE" });
  });
});
