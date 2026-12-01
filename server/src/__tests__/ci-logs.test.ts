import JSZip from "jszip";
import { describe, expect, it, vi } from "vitest";
import type { GhRunner } from "../gh-runner.js";
import { extractFailedLogsFromZip, runCiLogs } from "../tools/ci.js";

describe("ghwf_ci_logs raw ZIP extraction", () => {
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
});
