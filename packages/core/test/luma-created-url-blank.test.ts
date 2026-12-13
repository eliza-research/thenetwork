import { describe, expect, test } from "vitest";
import { detectExternalPromptInjection, normalizeLumaWebhookEvent, normalizeMeetupRsvpPoll, parseLumaCreatedEvent } from "../src/externalEvents.ts";
describe("parseLumaCreatedEvent url extraction", () => {
  test("blank top-level url falls back to nested, padded url trims", () => {
    expect(parseLumaCreatedEvent({ id: "e1", url: "  ", event: { url: " https://lu.ma/abc " } })).toEqual({ id: "e1", url: "https://lu.ma/abc" });
    expect(parseLumaCreatedEvent({ id: "e1", url: " " })).toEqual({ id: "e1" });
  });
});
