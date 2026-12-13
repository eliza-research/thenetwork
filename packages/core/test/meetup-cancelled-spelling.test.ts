import { describe, expect, test } from "vitest";
import { detectExternalPromptInjection, normalizeLumaWebhookEvent, normalizeMeetupRsvpPoll, parseLumaCreatedEvent } from "../src/externalEvents.ts";
describe("normalizeMeetupRsvpPoll cancelled spellings", () => {
  test("CANCELED and padded lowercase statuses cancel", () => {
    for (const status of ["CANCELED", " cancelled ", "AUTOSCHED_CANCELED"]) {
      expect(normalizeMeetupRsvpPoll({ data: { event: { id: "e1", status, rsvps: { edges: [] } } } }).cancelled, status).toBe(true);
    }
    expect(normalizeMeetupRsvpPoll({ data: { event: { id: "e1", status: "ACTIVE", rsvps: { edges: [] } } } }).cancelled).toBe(false);
  });
});
