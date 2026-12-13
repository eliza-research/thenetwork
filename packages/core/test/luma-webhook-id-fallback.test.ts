import { describe, expect, test } from "vitest";
import { detectExternalPromptInjection, normalizeLumaWebhookEvent, normalizeMeetupRsvpPoll, parseLumaCreatedEvent } from "../src/externalEvents.ts";
describe("normalizeLumaWebhookEvent id extraction", () => {
  test("blank primary ids fall back and padded ids trim", () => {
    const cancel = normalizeLumaWebhookEvent({ type: "event.canceled", data: { id: "  ", event_api_id: " evt_1 " } });
    expect(cancel).toMatchObject({ kind: "cancellation", eventExternalId: "evt_1" });
    const guest = normalizeLumaWebhookEvent({ type: "guest.registered", data: { id: "", api_id: " guest_1 ", event: { id: " " }, event_api_id: "evt_2", approval_status: "approved" } });
    expect(guest).toMatchObject({ kind: "rsvp", eventExternalId: "evt_2", guestExternalId: "guest_1" });
  });
});
