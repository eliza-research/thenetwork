import { describe, expect, it } from "vitest";
import { runDiff } from "../src/runDiff.ts";
import type { EngineRunSummary } from "../src/types.ts";

const summary = (byGenerator: Record<string, number>): EngineRunSummary => ({
  id: "run", at: 0, engineVersion: "1", proposals: 0,
  funnel: {}, byGenerator, proposalsByGenerator: {}, rejectedBy: {},
  fairness: {}, top: [],
} as unknown as EngineRunSummary);

describe("runDiff __proto__ key", () => {
  it("records the diff as an own entry instead of setting the prototype", () => {
    const b = summary(JSON.parse('{"__proto__": 3, "plain": 1}') as Record<string, number>);
    const diff = runDiff(summary({ plain: 1 }), b);
    expect(Object.hasOwn(diff.byGenerator, "__proto__")).toBe(true);
    expect(diff.byGenerator["__proto__"]).toEqual({ a: 0, b: 3, delta: 3 });
    expect(JSON.parse(JSON.stringify(diff.byGenerator))["__proto__"]).toEqual({ a: 0, b: 3, delta: 3 });
  });
});
