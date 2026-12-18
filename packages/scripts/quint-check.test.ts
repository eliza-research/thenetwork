import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { modelCacheKey, parseQuintCheckArgs } from "./quint-check.ts";

const root = join(import.meta.dirname, "../..");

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

    const simChanged = modelCacheKey(text, false, false, Number.POSITIVE_INFINITY, mutatedReader(".vibestack/vibestack/simulator.ts"));
    const runChanged = modelCacheKey(text, false, false, Number.POSITIVE_INFINITY, mutatedReader(".vibestack/vibestack/run.ts"));
    const checkerChanged = modelCacheKey(text, false, false, Number.POSITIVE_INFINITY, mutatedReader("packages/scripts/quint-check.ts"));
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

describe("quint-check CLI parsing", () => {
  it("accepts --flag=value and --flag value alike", () => {
    const eq = parseQuintCheckArgs(["--jobs=4", "--safety-samples=10", "--cache-dir=/tmp/q", "member_age"], {});
    expect(eq).toMatchObject({ jobs: 4, safetyCap: 10, cacheDir: "/tmp/q", named: ["member_age"] });
    const spaced = parseQuintCheckArgs(["--jobs", "4", "--verify"], {});
    expect(spaced).toMatchObject({ jobs: 4, verify: true, safetyCap: Infinity });
  });

  it("refuses an unknown option instead of running a weaker check", () => {
    expect(() => parseQuintCheckArgs(["--verfy"], {})).toThrow("unknown option --verfy");
    expect(() => parseQuintCheckArgs(["--jobs"], {})).toThrow("--jobs takes a value");
    expect(() => parseQuintCheckArgs(["--jobs=0"], {})).toThrow("--jobs takes a whole number");
  });
});
