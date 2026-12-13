import { describe, expect, it } from "vitest";
import { detectGaming } from "../src/detect.ts";

describe("detectGaming dedupe", () => {
  it("does not flag a staged self-pair", () => {
    const entries = Array.from({ length: 6 }, (_, i) => ({
      id: `e${i}`, t: 1000 + i, sign: 1, base: 1, member: "a", category: "attendance",
      provenance: { eventType: "plan_attended", origin: "member", verification: ["counterpart"], counterparts: ["a", "a"], confirmedBy: ["a", "a"], planId: `plan-${i}` },
    }));
    expect(detectGaming(entries as never, 2000)).toEqual([]);
  });
});
