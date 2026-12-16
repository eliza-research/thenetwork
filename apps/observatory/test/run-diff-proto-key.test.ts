import { describe, expect, test } from "vitest";
import { runDiff } from "../src/runDiff.ts";
import type { EngineRunSummary } from "../src/types.ts";

const summary = (over: Record<string, unknown>): EngineRunSummary =>
  ({
    id: "run",
    at: 0,
    engineVersion: "test",
    proposals: 0,
    funnel: {},
    byGenerator: {},
    proposalsByGenerator: {},
    rejectedBy: {},
    fairness: { lorenz: [] },
    top: [],
    ...over,
  }) as unknown as EngineRunSummary;

describe("runDiff __proto__ count key", () => {
  test("a __proto__ row is recorded as data, not swallowed as a prototype", () => {
    const a = summary({ rejectedBy: JSON.parse('{"__proto__": 2}') });
    const b = summary({ rejectedBy: JSON.parse('{"__proto__": 5, "other": 1}') });
    const diff = runDiff(a, b);
    expect(Object.hasOwn(diff.rejectedBy, "__proto__")).toBe(true);
    expect(diff.rejectedBy["__proto__"]).toEqual({ a: 2, b: 5, delta: 3 });
    expect(JSON.parse(JSON.stringify(diff.rejectedBy))["__proto__"]).toEqual({ a: 2, b: 5, delta: 3 });
  });

  test("a __proto__ row on one side only reads the other side as absent", () => {
    const a = summary({});
    const b = summary({ rejectedBy: JSON.parse('{"__proto__": 4}') });
    expect(runDiff(a, b).rejectedBy["__proto__"]).toEqual({ a: 0, b: 4, delta: 4 });
    expect(runDiff(b, a).rejectedBy["__proto__"]).toEqual({ a: 4, b: 0, delta: -4 });
  });

  test("ordinary rows are unchanged", () => {
    const diff = runDiff(summary({ byGenerator: { x: 1 } }), summary({ byGenerator: { x: 3, y: 2 } }));
    expect(diff.byGenerator).toEqual({ x: { a: 1, b: 3, delta: 2 }, y: { a: 0, b: 2, delta: 2 } });
  });
});
