import { describe, expect, test } from "vitest";
import { detectExternalPromptInjection, normalizeLumaWebhookEvent, normalizeMeetupRsvpPoll, parseLumaCreatedEvent } from "../src/externalEvents.ts";
describe("normalizeLumaWebhookEvent adult label variants", () => {
  test("18-years-or-older and question-field labels confirm an adult answer", () => {
    const a = normalizeLumaWebhookEvent({ type: "guest.registered", data: { id: "g1", event_api_id: "e1", approval_status: "approved", registration_answers: [{ label: "Are you 18 years or older?", answer: "yes" }, { label: "What are you into?", answer: "jazz records" }] } });
    expect(a).toMatchObject({ kind: "rsvp", confirmedAdult18Plus: true, answeredScreeningQuestion: true });
    const b = normalizeLumaWebhookEvent({ type: "guest.registered", data: { id: "g1", event_api_id: "e1", approval_status: "approved", registration_answers: [{ question: "Are you over 18?", answer: "yes" }, { question: "What are you into?", answer: "jazz records" }] } });
    expect(b).toMatchObject({ kind: "rsvp", confirmedAdult18Plus: true });
  });
});
