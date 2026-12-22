import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, test } from "vitest";
import type { Gate } from "../blocks/gate.ts";
import {
  canCacheBlockRun,
  finalizeWorkerOutcome,
  parsePositiveNumberFlag,
  resolveBlockName,
  validateCachedGates,
} from "../run.ts";

const run = promisify(execFile);
const cli = (args: string[]) => run(process.execPath, ["--import", "tsx", "packages/sim/run.ts", ...args], { timeout: 30_000 });

const passingGate = (block: string, name = "ok"): Gate => ({ block, name, pass: true, blocking: true });
const skippedPgGate = (block: string): Gate => ({
  block,
  name: "postgres scenario",
  pass: false,
  blocking: false,
  detail: "skipped (no Postgres)",
});

describe("packages/sim/run.ts hardening", () => {
  test("resolveBlockName uses own properties only and never reads Object.prototype", () => {
    expect(resolveBlockName("love")).toBe("love");
    expect(resolveBlockName("evals")).toBe("evals");
    expect(resolveBlockName("constructor")).toBe("constructor");
    expect(resolveBlockName("toString")).toBe("toString");
    expect(resolveBlockName("__proto__")).toBe("__proto__");
  });

  test("parsePositiveNumberFlag rejects bare, empty, non-positive, non-numeric, and duplicate flags", () => {
    expect(parsePositiveNumberFlag(["--only", "evals"], "max-cost-usd")).toEqual({ ok: true, value: undefined });
    expect(parsePositiveNumberFlag(["--max-cost-usd", "0.25"], "max-cost-usd")).toEqual({ ok: true, value: 0.25 });
    expect(parsePositiveNumberFlag(["--max-requests=80"], "max-requests")).toEqual({ ok: true, value: 80 });

    for (const bad of [
      ["--max-cost-usd"],
      ["--max-cost-usd="],
      ["--max-cost-usd", ""],
      ["--max-cost-usd", "--llm"],
      ["--max-cost-usd", "0"],
      ["--max-cost-usd", "-5"],
      ["--max-cost-usd", "NaN"],
      ["--max-cost-usd", "1,2"],
      ["--max-cost-usd", "0.25", "--max-cost-usd", "0.5"],
    ]) {
      expect(parsePositiveNumberFlag(bad, "max-cost-usd").ok, JSON.stringify(bad)).toBe(false);
    }
  });

  test("cache refuses empty runs and PG-skipped runs regardless of REQUIRE_PG", () => {
    expect(canCacheBlockRun("evals", [])).toBe(false);
    expect(canCacheBlockRun("evals", [passingGate("evals")])).toBe(true);
    expect(canCacheBlockRun("pipeline", [passingGate("pipeline"), skippedPgGate("pipeline")])).toBe(false);
    expect(canCacheBlockRun("safety", [passingGate("safety"), skippedPgGate("safety")])).toBe(false);
    expect(canCacheBlockRun("safety", [passingGate("safety")])).toBe(true);

    expect(validateCachedGates("safety", "h1", {
      ok: true,
      hash: "h1",
      block: "safety",
      gates: [passingGate("safety"), skippedPgGate("safety")],
    })).toBeUndefined();
    expect(validateCachedGates("evals", "h1", {
      ok: true,
      hash: "h1",
      block: "evals",
      gates: [],
    })).toBeUndefined();
    expect(validateCachedGates("evals", "h1", {
      ok: true,
      hash: "h1",
      block: "other",
      gates: [passingGate("evals")],
    })).toBeUndefined();
    expect(validateCachedGates("evals", "h1", {
      ok: true,
      hash: "h1",
      block: "evals",
      gates: [passingGate("evals")],
    })).toHaveLength(1);
  });

  test("finalizeWorkerOutcome fails closed on missing/empty/malformed output and non-zero/signaled exit", () => {
    const dir = mkdtempSync(join(tmpdir(), "sim-worker-outcome-"));
    try {
      const task = { id: "evals", block: "evals" };

      // 1. Valid JSON missing gates array -> must fail, not silently pass
      const missingGates = join(dir, "missing-gates.json");
      writeFileSync(missingGates, JSON.stringify({ block: "evals" }));
      const r1 = finalizeWorkerOutcome(task, missingGates, { code: 0, signal: null });
      expect(r1.cacheable).toBe(false);
      expect(r1.gates.some(g => g.blocking && !g.pass)).toBe(true);

      // 2. Empty gates array -> must fail and never cache
      const emptyGates = join(dir, "empty-gates.json");
      writeFileSync(emptyGates, JSON.stringify({ block: "evals", gates: [] }));
      const r2 = finalizeWorkerOutcome(task, emptyGates, { code: 0, signal: null });
      expect(r2.cacheable).toBe(false);
      expect(r2.gates.some(g => g.blocking && !g.pass)).toBe(true);

      // 3. Worker wrote passing gates then exited non-zero or was killed by signal -> must fail
      const crashAfterWrite = join(dir, "crash-after-write.json");
      writeFileSync(crashAfterWrite, JSON.stringify({ block: "evals", gates: [passingGate("evals")] }));
      const r3 = finalizeWorkerOutcome(task, crashAfterWrite, { code: 1, signal: null });
      expect(r3.cacheable).toBe(false);
      expect(r3.gates.some(g => g.blocking && !g.pass)).toBe(true);

      const r4 = finalizeWorkerOutcome(task, crashAfterWrite, { code: null, signal: "SIGABRT" });
      expect(r4.cacheable).toBe(false);
      expect(r4.gates.some(g => g.blocking && !g.pass)).toBe(true);

      // 4. Clean exit with passing gates -> passes and is cacheable
      const r5 = finalizeWorkerOutcome(task, crashAfterWrite, { code: 0, signal: null });
      expect(r5.cacheable).toBe(true);
      expect(r5.gates.some(g => g.blocking && !g.pass)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("CLI rejects prototype block names and bare budget flags with exit code 2", async () => {
    await expect(cli(["--only", "constructor"])).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining("unknown block: constructor"),
    });
    await expect(cli(["--only", "evals", "--max-cost-usd"])).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining("--max-cost-usd must be a positive number"),
    });
    await expect(cli(["--only", "evals", "--max-requests="])).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining("--max-requests must be a positive number"),
    });
  }, 60_000);
});
