import { describe, expect, test } from "vitest";
import { safetyInfo } from "../src/health.ts";

describe("safetyInfo minors", () => {
  test("the same minor listed twice is listed once", () => {
    const m = { id: "m1", name: "Minor", minor: true, joined: true, declined: false };
    const u = { id: "m2", name: "Unknown", minor: true, ageUnknown: true, joined: true, declined: false };
    const out = safetyInfo({ now: 0, cases: [], members: [m, { ...m }, u, { ...u }], opps: [], watch: [], hold: [], canAct: false } as never);
    expect(out.minors.members).toEqual(["m1"]);
    expect(out.minors.unknownAge).toEqual(["m2"]);
  });
});
