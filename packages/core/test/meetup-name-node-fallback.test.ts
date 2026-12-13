import { describe, expect, test } from "vitest";
import { normalizeMeetupRsvpPoll } from "../src/externalEvents.ts";
describe("normalizeMeetupRsvpPoll name fallback", () => {
  test("blank member name falls back to node name", () => {
    const out = normalizeMeetupRsvpPoll({ data: { event: { id: "e1", status: "ACTIVE", rsvps: { edges: [{ node: { id: "r1", status: "YES", name: "Maya Chen", member: { id: "m1", name: "  " }, answer: { text: "yes, jazz" } } }] } } } });
    expect(out.rsvps[0]?.firstName).toBe("Maya");
  });
});
