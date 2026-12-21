import { describe, expect, test } from "vitest";
import { safetyInfo } from "../src/health.ts";

describe("safetyInfo watch and hold lists", () => {
  test("a member listed twice is listed once", () => {
    const out = safetyInfo({ now: 0, cases: [], members: [], opps: [], watch: ["m1", "m2", "m1"], hold: ["m3", "m3"], canAct: false } as never);
    expect(out.watch).toEqual(["m1", "m2"]);
    expect(out.hold).toEqual(["m3"]);
  });
});
