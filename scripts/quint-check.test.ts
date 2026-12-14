import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bounds, modelCacheKey, parseQuintCheckArgs } from "./quint-check.ts";

const root = join(import.meta.dirname, "..");

const mutatedReader = (rel: string) => {
  const target = join(root, rel);
  return (path: string) => (path === target ? Buffer.concat([readFileSync(path), Buffer.from("\nconst mutated = true;\n")]) : readFileSync(path));
};

describe("quint-check cache key", () => {
  it("changes when simulator.ts, run.ts, or quint-check.ts changes", () => {
    const text = "module probe\n";
    const baseline = modelCacheKey(text, false, false, Number.POSITIVE_INFINITY);
    expect(baseline).toMatch(/^[0-9a-f]{24}$/);
    expect(modelCacheKey(text, false, false, Number.POSITIVE_INFINITY)).toBe(baseline);

    const simChanged = modelCacheKey(text, false, false, Number.POSITIVE_INFINITY, mutatedReader("tools/vibestack/vibestack/simulator.ts"));
    const runChanged = modelCacheKey(text, false, false, Number.POSITIVE_INFINITY, mutatedReader("tools/vibestack/vibestack/run.ts"));
    const checkerChanged = modelCacheKey(text, false, false, Number.POSITIVE_INFINITY, mutatedReader("scripts/quint-check.ts"));
    const unrelatedChanged = modelCacheKey(text, false, false, Number.POSITIVE_INFINITY, mutatedReader("package.json"));

    expect(simChanged).not.toBe(baseline);
    expect(runChanged).not.toBe(baseline);
    expect(checkerChanged).not.toBe(baseline);
    expect(new Set([baseline, simChanged, runChanged, checkerChanged]).size).toBe(4);
    expect(unrelatedChanged).toBe(baseline);
  });

  it("changes when check options or model text change", () => {
    const base = modelCacheKey("module a\n", false, false, Number.POSITIVE_INFINITY);
    expect(modelCacheKey("module b\n", false, false, Number.POSITIVE_INFINITY)).not.toBe(base);
    expect(modelCacheKey("module a\n", true, false, Number.POSITIVE_INFINITY)).not.toBe(base);
    expect(modelCacheKey("module a\n", false, true, Number.POSITIVE_INFINITY)).not.toBe(base);
    expect(modelCacheKey("module a\n", false, false, 100)).not.toBe(base);
  });
});

describe("quint-check argument parsing", () => {
  it("honours --flag=value and rejects unknown or value-less flags instead of running a weaker check", () => {
    const parsed = parseQuintCheckArgs(["--verify=true", "--safety-samples=100", "--jobs", "2", "candidate_pool"], {}, 4);
    expect(parsed.verify).toBe(true);
    expect(parsed.safetyCap).toBe(100);
    expect(parsed.jobs).toBe(2);
    expect(parsed.named).toEqual(["candidate_pool"]);
    expect(parseQuintCheckArgs(["--verify=false"], {}, 4).verify).toBe(false);
    expect(() => parseQuintCheckArgs(["--verfy", "candidate_pool"], {}, 4)).toThrow("Unknown flag --verfy");
    expect(() => parseQuintCheckArgs(["candidate_pool", "--cache-dir"], {}, 4)).toThrow("--cache-dir needs a value");
    expect(() => parseQuintCheckArgs(["--jobs=0"], {}, 4)).toThrow("--jobs takes a whole number of 1 or more");
    expect(() => parseQuintCheckArgs(["--safety-samples", "many"], {}, 4)).toThrow("--safety-samples takes a whole number of 1 or more");
  });

  it("rejects zero quint-check bounds, which would make simulation/verification vacuous", () => {
    expect(bounds("// quint-check: max-steps=5 verify-steps=3")).toMatchObject({ maxSteps: 5, verifySteps: 3 });
    expect(() => bounds("// quint-check: verify-steps=0")).toThrow("verify-steps must be 1 or more");
    expect(() => bounds("// quint-check: max-samples=0")).toThrow("max-samples must be 1 or more");
  });
});
