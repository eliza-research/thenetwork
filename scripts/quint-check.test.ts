import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { modelCacheKey } from "./quint-check.ts";

const root = join(import.meta.dirname, "..");

const mutatedReader = (rel: string) => {
  const target = join(root, rel);
  return (path: string) => (path === target ? Buffer.concat([readFileSync(path), Buffer.from("\nconst mutated = true;\n")]) : readFileSync(path));
};

describe("quint-check cache key", () => {
  it("changes when simulator.ts, run.ts, quint-check.ts, memory.ts, process.ts, or streams.ts changes", () => {
    const text = "module probe\n";
    const baseline = modelCacheKey(text, false, false, Number.POSITIVE_INFINITY);
    expect(baseline).toMatch(/^[0-9a-f]{24}$/);
    expect(modelCacheKey(text, false, false, Number.POSITIVE_INFINITY)).toBe(baseline);

    const simChanged = modelCacheKey(text, false, false, Number.POSITIVE_INFINITY, mutatedReader("tools/vibestack/vibestack/simulator.ts"));
    const runChanged = modelCacheKey(text, false, false, Number.POSITIVE_INFINITY, mutatedReader("tools/vibestack/vibestack/run.ts"));
    const checkerChanged = modelCacheKey(text, false, false, Number.POSITIVE_INFINITY, mutatedReader("scripts/quint-check.ts"));
    const memoryChanged = modelCacheKey(text, false, false, Number.POSITIVE_INFINITY, mutatedReader("tools/vibestack/vibestack/memory.ts"));
    const processChanged = modelCacheKey(text, false, false, Number.POSITIVE_INFINITY, mutatedReader("packages/core/src/runtime/process.ts"));
    const streamsChanged = modelCacheKey(text, false, false, Number.POSITIVE_INFINITY, mutatedReader("packages/core/src/runtime/streams.ts"));
    const unrelatedChanged = modelCacheKey(text, false, false, Number.POSITIVE_INFINITY, mutatedReader("package.json"));

    expect(simChanged).not.toBe(baseline);
    expect(runChanged).not.toBe(baseline);
    expect(checkerChanged).not.toBe(baseline);
    expect(memoryChanged).not.toBe(baseline);
    expect(processChanged).not.toBe(baseline);
    expect(streamsChanged).not.toBe(baseline);
    expect(new Set([baseline, simChanged, runChanged, checkerChanged, memoryChanged, processChanged, streamsChanged]).size).toBe(7);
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
