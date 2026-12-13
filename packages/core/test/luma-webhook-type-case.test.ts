import { describe, expect, test } from "vitest";
import { detectExternalPromptInjection, normalizeLumaWebhookEvent, normalizeMeetupRsvpPoll, parseLumaCreatedEvent } from "../src/externalEvents.ts";
describe("normalizeLumaWebhookEvent type spellings", () => {
  test("padded/capitalised guest and cancelled-spelling event types map", () => {
    const guest = normalizeLumaWebhookEvent({ type: " Guest.Registered ", data: { id: "g1", event_api_id: "e1", approval_status: "approved" } });
    expect(guest.kind).toBe("rsvp");
    const cancel = normalizeLumaWebhookEvent({ type: "event.cancelled", data: { id: "e1" } });
    expect(cancel).toMatchObject({ kind: "cancellation", eventExternalId: "e1" });
    expect(normalizeLumaWebhookEvent({ type: "guest.deleted", data: {} }).kind).toBe("ignored");
  });
});
