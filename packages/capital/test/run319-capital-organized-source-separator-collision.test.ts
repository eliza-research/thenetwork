import { describe, expect, test } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

describe("capital-organized-source-separator-collision", () => {
  test("capital-organized-source-separator-collision", () => {
    const L = new CapitalLedger(); const t = 1_700_000_000_000;
    for (const [i, m] of ["a|b", "a", "x", "y"].entries()) L.record({ id: `j${i}`, t: t + i, type: "member_joined", member: m, age: 30 });
    L.record({ id: "o1", t: t + 10, type: "organized", organizer: "a|b", planId: "c", publicVenue: true, recurring: false, attendees: ["x", "y"], label: "plan" });
    L.record({ id: "o2", t: t + 11, type: "organized", organizer: "a", planId: "b|c", publicVenue: true, recurring: false, attendees: ["x", "y"], label: "plan" });
    expect(L.balance("a")).toBeGreaterThan(0);
  });
});
