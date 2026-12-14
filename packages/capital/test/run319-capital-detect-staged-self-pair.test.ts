import { describe, expect, test } from "vitest";
import { detectGaming } from "../src/detect.ts";

describe("capital-detect-staged-self-pair", () => {
  test("capital-detect-staged-self-pair", () => {
    const entry = (i: number) => ({ id: `e${i}`, member: "m1", t: 1000 + i, category: "attendance", sign: 1, amount: 1, base: 1, multiplier: 1, provenance: { eventId: `ev${i}`, eventType: "plan_attended", counterparts: ["m1"], confirmedBy: [], outcome: "attended", planId: `p${i}`, origin: "member", verification: ["counterpart"] } });
    expect(detectGaming([0,1,2,3,4,5].map(entry) as never, 2000)).toEqual([]);
  });
});
