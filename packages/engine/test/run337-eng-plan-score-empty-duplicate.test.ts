import { describe, expect, test } from "vitest";
import { scorePlanGroup } from "../src/plans.ts";

describe("eng-plan-score-empty-duplicate", () => {
  test("eng-plan-score-empty-duplicate", () => {
    const m = (id: string) => ({ id, fit: 1, venueFit: 1, timeFit: 1 }) as never;
    expect(scorePlanGroup([], () => 0.5, () => false)).toBeNull();
    expect(scorePlanGroup([m("a"), m("a")], () => 0.5, () => false)).toBeNull();
    expect(scorePlanGroup([m("a"), m("b")], () => 0.5, () => false)?.score).toBeGreaterThan(0);
    expect(scorePlanGroup([m("a"), m("b")], () => NaN, () => false)).toBeNull(); expect(scorePlanGroup([{ ...(m("a") as object), fit: NaN } as never, m("b")], () => 0.5, () => false)).toBeNull();
  });
});
