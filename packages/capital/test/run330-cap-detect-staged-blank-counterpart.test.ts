import { describe, expect, test } from "vitest";
import { detectGaming } from "../src/detect.ts";

describe("cap-detect-staged-blank-counterpart", () => {
  test("cap-detect-staged-blank-counterpart", () => {
    const mk = (cp: string) => Array.from({ length: 6 }, (_, i) => ({ id: `a${i}`, member: "m", t: 1000 + i, category: "attendance", sign: 1, amount: 2, base: 2, multiplier: 1, provenance: { eventId: `a${i}`, eventType: "plan_attended", planId: `p${i}`, counterparts: [cp], confirmedBy: [cp], verification: ["counterpart"], origin: "member", outcome: "x" } })); expect(detectGaming(mk("") as never, 2000).map(f => f.kind)).not.toContain("staged_meetup");
    expect(detectGaming(mk("p") as never, 2000).map(f => f.kind)).toContain("staged_meetup");
  });
});
