import { describe, expect, test } from "vitest";
import { scorePlanGroup, type PlanMemberInput } from "../src/plans.ts";

const member = (id: string, fit = 1): PlanMemberInput =>
  ({ id: id as PlanMemberInput["id"], fit, venueFit: 1, timeFit: 1 });
const compat = () => 1;
const familiar = () => false;

describe("scorePlanGroup roster bounds", () => {
  test("empty and duplicate rosters are not scorable", () => {
    expect(scorePlanGroup([], compat, familiar)).toBeNull();
    expect(scorePlanGroup([member("a"), member("a")], compat, familiar)).toBeNull();
  });

  test("non-finite fits and compat values keep the score finite", () => {
    const scored = scorePlanGroup([member("a", NaN), member("b")], () => NaN, familiar);
    expect(scored).not.toBeNull();
    expect(Number.isFinite(scored!.score)).toBe(true);
    expect(scored!.u["a" as PlanMemberInput["id"]]).toBe(0);
  });

  test("a normal pair still scores, and a hard block still returns null", () => {
    const scored = scorePlanGroup([member("a"), member("b")], compat, familiar);
    expect(scored!.score).toBeGreaterThan(0);
    expect(scorePlanGroup([member("a"), member("b")], () => -Infinity, familiar)).toBeNull();
  });
});
