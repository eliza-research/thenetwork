import { describe, expect, test } from "vitest";
import { detectGaming } from "../src/detect.ts";

describe("cap-detect-staged-self-counterpart", () => {
  test("cap-detect-staged-self-counterpart", () => {
    const entry = (i: number) => ({ id: `e${i}`, member: "a", t: 1000 + i, category: "attendance", sign: 1, amount: 2, base: 2, multiplier: 1, provenance: { eventId: `ev${i}`, eventType: "plan_attended", counterparts: ["a"], confirmedBy: [], outcome: "attended", planId: `p${i}`, origin: "member", verification: ["counterpart"] } }) as never;
    expect(detectGaming([0, 1, 2, 3, 4, 5].map(entry), 100000)).toEqual([]);
  });
});
