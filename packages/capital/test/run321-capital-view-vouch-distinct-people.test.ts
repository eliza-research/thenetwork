import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("capital-view-vouch-distinct-people", () => {
  test("capital-view-vouch-distinct-people", () => {
    const entry = (id: string) => ({ id, member: "m1", t: 0, category: "vouch", sign: 1, amount: 1, base: 1, multiplier: 1, provenance: { eventId: id, eventType: "value_received", counterparts: ["invitee1"], confirmedBy: [], outcome: "vouch" } }) as never;
    expect(whatYouBuilt([entry("e1"), entry("e2")])).toContain("someone who is now active");
    expect(whatYouBuilt([entry("e1")])).toContain("someone who is now active");
  });
});
