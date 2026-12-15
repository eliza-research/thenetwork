import { describe, expect, test } from "vitest";
import { attendedGroup } from "../src/packs/friendship/rules.ts";

describe("eng-attended-group-duplicates", () => {
  test("eng-attended-group-duplicates", () => {
    const w = { now: 100, interactions: [{ id: "a", outcome: "completed", participants: ["m1", "m1", "m2"], at: 50 }] } as never;
    expect(attendedGroup(w, "m1" as never)).toBe(false);
    const w2 = { now: 100, interactions: [{ id: "b", outcome: "completed", participants: ["m1", "m2", "m3"], at: Number.NaN }] } as never;
    expect(attendedGroup(w2, "m1" as never)).toBe(false);
    const w3 = { now: 100, interactions: [{ id: "c", outcome: "completed", participants: ["m1", "m2", "m3"], at: 50 }] } as never;
    expect(attendedGroup(w3, "m1" as never)).toBe(true);
    const w4 = { now: 100, interactions: [{ id: "d", opportunityId: "opp1", outcome: "completed", participants: ["m1", "m2", "m3"], at: 50 }, { id: "e", opportunityId: "opp1", outcome: "no_show", participants: ["m1", "m2", "m3"], noShowBy: ["m3"], at: 50 }] } as never;
    expect(attendedGroup(w4, "m1" as never)).toBe(false);
    const w5 = { now: 100, interactions: [{ id: "f", opportunityId: "opp2", outcome: "completed", participants: ["m1", "m2", "m3", "m4"], at: 50 }, { id: "g", opportunityId: "opp2", outcome: "no_show", participants: ["m1", "m2", "m3", "m4"], noShowBy: ["m4"], at: 50 }] } as never;
    expect(attendedGroup(w5, "m1" as never)).toBe(true);
  });
});
