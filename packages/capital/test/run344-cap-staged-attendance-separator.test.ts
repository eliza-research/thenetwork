import { describe, expect, test } from "vitest";
import { detectGaming } from "../src/detect.ts";

describe("cap-staged-attendance-separator", () => {
  test("cap-staged-attendance-separator", () => {
    const entry = (id: string, member: string, cp: string, planId: string) => ({ id, member, t: 1000, category: "attendance", sign: 1, amount: 1, base: 1, multiplier: 1, provenance: { eventId: id, eventType: "plan_attended", counterparts: [cp], confirmedBy: [cp], outcome: "attended", planId, origin: "member", verification: ["counterpart"] } }) as never;
    const entries = [entry("e1", "a|b", "c", "p1"), entry("e2", "a|b", "c", "p2"), entry("e3", "a|b", "c", "p3"), entry("e4", "a|b", "c", "p4"), entry("e5", "a|b", "c", "p5"), entry("e6", "a|b", "c", "p6")];
    expect(detectGaming(entries, 2000).some(f => f.kind === "staged_meetup")).toBe(true);
    const colliding = [entry("f1", "a|b", "c", "p1"), entry("f2", "a|b", "c", "p2"), entry("f3", "a|b", "c", "p3"), entry("f4", "a", "b|c", "p4"), entry("f5", "a", "b|c", "p5"), entry("f6", "a", "b|c", "p6")];
    expect(detectGaming(colliding, 2000).some(f => f.kind === "staged_meetup")).toBe(false);
  });
});
