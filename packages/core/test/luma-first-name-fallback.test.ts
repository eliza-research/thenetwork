import { describe, expect, test } from "vitest";
import { detectExternalPromptInjection, normalizeLumaWebhookEvent, normalizeMeetupRsvpPoll, parseLumaCreatedEvent } from "../src/externalEvents.ts";
describe("normalizeLumaWebhookEvent first name fallback", () => {
  test("blank user_first_name does not hide user_name", () => {
    const guest = normalizeLumaWebhookEvent({ type: "guest.registered", data: { id: "g1", event_api_id: "e1", user_first_name: "  ", user_name: "Jane Smith", approval_status: "approved" } });
    expect(guest).toMatchObject({ kind: "rsvp", firstName: "Jane" });
    const plain = normalizeLumaWebhookEvent({ type: "guest.registered", data: { id: "g1", event_api_id: "e1", user_first_name: "Alex", user_name: "Jane Smith", approval_status: "approved" } });
    expect(plain).toMatchObject({ kind: "rsvp", firstName: "Alex" });
  });
});
