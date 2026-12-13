import { describe, expect, test } from "vitest";
import { buildMeetupCreateEventRequest } from "../src/externalEvents.ts";
describe("buildMeetupCreateEventRequest blank slots", () => {
const draft = {
  id: "ev_ext_1", city: "nyc" as const, platform: "meetup" as const, source: "official_api" as const,
  title: "East Village Board Games", interest: "board games",
  description: "Low-key casual tabletop evening for local players.",
  venueName: "Hex & Co", venueAddress: "801 Broadway, New York, NY",
  arrivalLandmark: "Back communal table near the window", isPublicVenue: true,
  venueWalkInCapacity: 14, startIso: "2026-12-05T19:00:00-05:00", endIso: "2026-12-05T21:00:00-05:00",
  timezone: "America/New_York", anchorFirstName: "Maya", confirmedNetworkAnchors: 1,
  confirmedNetworkTotal: 3, targetRoomSize: 8, reviewApproved: true, allParticipantsAdult: true,
  hideGuestList: true, approvalRequired: true, externalCrowdDisclosed: true,
};
  test("blank venueId omitted, groupUrlname trimmed", () => {
    const built = buildMeetupCreateEventRequest(draft, "  nyc-games  ", "oauth_tok_1", "  ");
    expect(built.ok).toBe(true);
    if (built.ok) {
      const input = (built.request.body.variables as { input: Record<string, unknown> }).input;
      expect(input.groupUrlname).toBe("nyc-games");
      expect(input.venueId).toBeUndefined();
    }
    const withVenue = buildMeetupCreateEventRequest(draft, "nyc-games", "oauth_tok_1", " venue_1 ");
    expect(withVenue.ok).toBe(true);
    if (withVenue.ok) {
      const input = (withVenue.request.body.variables as { input: Record<string, unknown> }).input;
      expect(input.venueId).toBe("venue_1");
    }
  });
});
