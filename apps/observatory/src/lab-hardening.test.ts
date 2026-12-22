import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { Lab, resultsOf } from "./lab.ts";

describe("observatory lab hardening", () => {
  test("resultsOf ignores leading JSON log lines and locates the final multiline results payload", () => {
    const stdout = [
      '{"level":"info","msg":"booting"}',
      '{"level":"warn","msg":"no api key"}',
      "{",
      '  "results": [',
      '    { "arm": "consent", "app": "love", "pack": "love" }',
      "  ]",
      "}",
    ].join("\n");
    const parsed = resultsOf(stdout);
    expect(parsed?.results).toHaveLength(1);
    expect(parsed?.results?.[0]?.arm).toBe("consent");

    // Non-results JSON (e.g. a log object alone or primitive) returns undefined
    expect(resultsOf('{"level":"info","msg":"only log"}')).toBeUndefined();
    expect(resultsOf("42")).toBeUndefined();
  });

  test("Lab.load skips malformed saved files and marks DEFAULT_APP runs with foreign app results as failed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lab-hardening-"));
    try {
      await writeFile(join(dir, "bad-null.json"), "null");
      await writeFile(
        join(dir, "bad-shape.json"),
        JSON.stringify({ id: "bad", request: { arms: ["consent"], seeds: [1], days: 1 }, results: null, createdAt: "nope" }),
      );
      await writeFile(
        join(dir, "foreign-ntwrk.json"),
        JSON.stringify({
          id: "run-foreign",
          request: { arms: ["consent"], seeds: [1], days: 1, app: "ntwrk" },
          requestedBy: "staff",
          status: "done",
          createdAt: 1000,
          progress: { done: 1, total: 1 },
          results: [{ arm: "consent", seed: 1, app: "love", pack: "love", everyoneYes: null, accept: null, meetings: null, judgeInvariants: null, canaryLeaks: null, minorContacts: null }],
          file: join(dir, "foreign-ntwrk.json"),
        }),
      );
      const lab = new Lab({ dir, concurrency: 0 });
      const runs = await lab.list();
      expect(runs).toHaveLength(1);
      expect(runs[0]!.id).toBe("run-foreign");
      expect(runs[0]!.status).toBe("failed");
      expect(runs[0]!.results).toEqual([]);
      await lab.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("Lab sanitizes non-positive concurrency and creates dir on save even when disabled: true", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lab-disabled-"));
    const nested = join(dir, "nested", "runs");
    try {
      const lab = new Lab({
        dir: nested,
        disabled: true,
        concurrency: 0,
        script: join(dir, "missing-script.ts"),
      });
      const run = await lab.start({ arms: ["consent"], seeds: [1], days: 1, app: "love" }, "staff@example.test");
      expect(run.id).toMatch(/^lab-/);
      // Wait for the child failure to settle (proving concurrency: 0 did not deadlock the queue)
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const cur = await lab.get(run.id);
        if (cur && (cur.status === "failed" || cur.status === "done")) break;
        await new Promise(r => setTimeout(r, 50));
      }
      const final = await lab.get(run.id);
      expect(final?.status).toBe("failed");
      await lab.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("resultsOf recovers a multiline results payload even when followed by a trailing JSON log line", () => {
  const out = 'log\n{\n  "results": [{"arm": "x"}]\n}\n{"level": "info"}';
  expect(resultsOf(out)).toEqual({ results: [{ arm: "x" }] });
});
