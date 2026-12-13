import { describe, expect, test } from "vitest";
import { normalizeLumaWebhookEvent } from "../src/externalEvents.ts";
describe("normalizeLumaWebhookEvent malformed answers", () => {
  test("null and non-object answers are skipped, real answers still read", () => {
    const guest = normalizeLumaWebhookEvent({ type: "guest.registered", data: { id: "g1", event_api_id: "e1", approval_status: "approved", registration_answers: [null, "junk", { label: "adult_18_plus", answer: "yes" }, { label: "interest", answer: "jazz records" }] } });
    expect(guest).toMatchObject({ kind: "rsvp", confirmedAdult18Plus: true, answeredScreeningQuestion: true });
  });
});
