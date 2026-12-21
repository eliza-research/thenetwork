import { describe, expect, test } from "vitest";
import { safetyInfo } from "../src/health.ts";

describe("safetyInfo cases", () => {
  test("the same case listed twice is listed once", () => {
    const c = { id: "c1", memberId: "m1", opened: 0, level: "watch", status: "open", events: [] };
    const out = safetyInfo({ now: 0, cases: [c, { ...c }], members: [], opps: [], watch: [], hold: [], canAct: false } as never);
    expect(out.cases.map(x => x.id)).toEqual(["c1"]);
  });
});
