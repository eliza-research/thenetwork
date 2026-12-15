import { describe, expect, test } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

describe("cap-removed-organized-attendees", () => {
  test("cap-removed-organized-attendees", () => {
    const L = new CapitalLedger(); const t = 1700000000000;
    for (const [i, m] of ["org", "x", "y"].entries()) L.record({ id: `j${i}`, t: t + i, type: "member_joined", member: m, age: 30 });
    L.record({ id: "r1", t: t + 3, type: "member_removed", member: "x", reason: "other" } as never);
    L.record({ id: "r2", t: t + 4, type: "member_removed", member: "y", reason: "other" } as never);
    expect(L.record({ id: "o1", t: t + 5, type: "organized", organizer: "org", planId: "p1", publicVenue: true, recurring: false, attendees: ["x", "y"], label: "dinner" }).length).toBe(0);
    const L2 = new CapitalLedger();
    for (const [i, m] of ["org", "x", "y"].entries()) L2.record({ id: `j${i}`, t: t + i, type: "member_joined", member: m, age: 30 });
    expect(L2.record({ id: "o1", t: t + 5, type: "organized", organizer: "org", planId: "p1", publicVenue: true, recurring: false, attendees: ["x", "y"], label: "dinner" }).length).toBe(1);
  });
});
