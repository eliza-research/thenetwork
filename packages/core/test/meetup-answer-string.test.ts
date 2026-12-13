import { describe, expect, test } from "vitest";
import { detectExternalPromptInjection, normalizeLumaWebhookEvent, normalizeMeetupRsvpPoll, parseLumaCreatedEvent } from "../src/externalEvents.ts";
describe("normalizeMeetupRsvpPoll string answers", () => {
  test("a plain-string answer confirms adult + hobby detail", () => {
    const out = normalizeMeetupRsvpPoll({ data: { event: { id: "e1", status: "ACTIVE", rsvps: { edges: [{ node: { id: "r1", status: "YES", member: { id: "m1", name: "Jane Smith" }, answer: "yes, I love jazz records" } }] } } } });
    expect(out.rsvps[0]).toMatchObject({ confirmedAdult18Plus: true, answeredScreeningQuestion: true });
  });
});
