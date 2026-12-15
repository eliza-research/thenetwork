import { describe, expect, test } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

describe("cap-organized-recurring-repeat", () => {
  test("cap-organized-recurring-repeat", () => {
    const joined = (l: CapitalLedger, id: string, t: number) => l.record({ id: `join-${id}`, t, type: "member_joined", member: id, age: 30 } as never);
    const l = new CapitalLedger(); joined(l, "org", 1); joined(l, "a", 2); joined(l, "b", 3);
    const session = (id: string, t: number) => l.record({ id, t, type: "organized", organizer: "org", planId: "crew1", publicVenue: true, recurring: true, attendees: ["a", "b"], label: "climbing night" } as never);
    expect(session("s1", 10).length).toBe(1); expect(session("s2", 20).length).toBe(1);
  });
});
