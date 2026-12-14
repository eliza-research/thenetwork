import { describe, expect, test } from "vitest";
import { detectGaming } from "../src/detect.ts";

describe("capital-detect-staged-blank-plan", () => {
  test("capital-detect-staged-blank-plan", () => {
    const ev = (id: string, t: number) => ({ id, t, member: "a", category: "attendance", sign: 1, base: 1, provenance: { counterparts: ["b"], confirmedBy: ["b"], eventType: "plan_attended", origin: "member", verification: ["counterpart"], planId: "  ", eventId: "same" } }); const flags = detectGaming([ev("e1", 1), ev("e2", 2), ev("e3", 3)] as never, 10); expect(flags.filter((f) => f.kind === "staged_meetup")).toHaveLength(0);
    const ev2 = (id: string, planId: string, t: number) => ({ id, t, member: "a", category: "attendance", sign: 1, base: 1, provenance: { counterparts: ["b"], confirmedBy: ["b"], eventType: "plan_attended", origin: "member", verification: ["counterpart"], planId, eventId: "same" } }); const flags2 = detectGaming([ev2("e1", "p1", 1), ev2("e2", "p2", 2), ev2("e3", "p3", 3)] as never, 10); expect(flags2.filter((f) => f.kind === "staged_meetup")).toHaveLength(1);
  });
});
