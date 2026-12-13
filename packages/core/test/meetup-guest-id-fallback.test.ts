import { describe, expect, test } from "vitest";
import { detectExternalPromptInjection, normalizeLumaWebhookEvent, normalizeMeetupRsvpPoll, parseLumaCreatedEvent } from "../src/externalEvents.ts";
describe("normalizeMeetupRsvpPoll guest id extraction", () => {
  test("blank member id falls back to node id, padded ids trim", () => {
    const out = normalizeMeetupRsvpPoll({ data: { event: { id: "e1", status: "ACTIVE", rsvps: { edges: [{ node: { id: " rsvp_1 ", status: "YES", member: { id: " ", name: "Jane Smith" }, answer: { text: "yes, jazz" } } }] } } } });
    expect(out.rsvps[0]?.guestExternalId).toBe("rsvp_1");
  });
});
