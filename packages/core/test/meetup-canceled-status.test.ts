import { describe, expect, test } from "vitest";
import { normalizeMeetupRsvpPoll } from "../src/externalEvents.ts";
describe("normalizeMeetupRsvpPoll canceled spelling", () => {
  test("CANCELED event and waitlisted RSVP read correctly", () => {
    const out = normalizeMeetupRsvpPoll({ event: { id: "e1", status: " canceled ", rsvps: { edges: [
      { node: { status: " waitlisted ", member: { id: "m1", name: "Ana" }, answer: { text: "yes, into hiking" } } },
    ] } } });
    expect(out.cancelled).toBe(true);
    expect(out.rsvps[0]!.status).toBe("waitlist");
  });
  test("control: active event is not cancelled", () => {
    const out = normalizeMeetupRsvpPoll({ event: { id: "e1", status: "ACTIVE", rsvps: { edges: [] } } });
    expect(out.cancelled).toBe(false);
  });
});
