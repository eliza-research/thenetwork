import { describe, expect, test } from "vitest";
import { normalizeMeetupRsvpPoll } from "../src/externalEvents.ts";
describe("normalizeMeetupRsvpPoll malformed edges", () => {
  test("null edges are skipped, real RSVPs still read", () => {
    const out = normalizeMeetupRsvpPoll({ data: { event: { id: "e1", status: "ACTIVE", rsvps: { edges: [null, { node: { id: "r1", status: "YES", member: { id: "m1", name: "Jane Smith" }, answer: { text: "yes, jazz" } } }] } } } });
    expect(out.rsvps).toHaveLength(1);
    expect(out.rsvps[0]?.guestExternalId).toBe("m1");
  });
});
