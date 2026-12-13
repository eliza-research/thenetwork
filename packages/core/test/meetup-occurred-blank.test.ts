import { describe, expect, test } from "vitest";
import { normalizeMeetupRsvpPoll } from "../src/externalEvents.ts";
describe("normalizeMeetupRsvpPoll occurredAt fallback", () => {
  test("blank updated falls back, padded updated trims", () => {
    const mk = (updated: string) => normalizeMeetupRsvpPoll({ data: { event: { id: "e1", status: "ACTIVE", rsvps: { edges: [{ node: { id: "r1", status: "YES", updated, member: { id: "m1", name: "Jane Smith" }, answer: { text: "yes, jazz" } } }] } } } }, "2026-11-19T00:00:00Z");
    expect(mk("  ").rsvps[0]?.occurredAtIso).toBe("2026-11-19T00:00:00Z");
    expect(mk(" 2026-11-20T00:00:00Z ").rsvps[0]?.occurredAtIso).toBe("2026-11-20T00:00:00Z");
  });
});
