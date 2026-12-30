import { describe, expect, it } from "vitest";
import type { ExternalRecommendation } from "@thenetwork/core";
import { formatExternalRecsSms } from "../service/fallback.ts";

const rec = (venue?: string): ExternalRecommendation => ({
  id: "gallery-night-1",
  provider: "meetup",
  kind: "ExtPublicEvent",
  domain: "friendship",
  city: "nyc",
  title: "Gallery Night",
  summary: "An evening gallery opening.",
  url: "https://www.meetup.com/nyc-art/events/101/",
  ...(venue !== undefined ? { venue } : {}),
  audienceCeiling: "AudienceAdult18",
  vettedAllAges: false,
  tags: [],
  attribution: "External listing",
  simHashHex: "0000000000000000",
  fetchedAt: 0,
  expiresAt: 1,
});

describe("formatExternalRecsSms venue", () => {
  it("caps a long venue at the title's 80 chars so the link and controls stay in the SMS", () => {
    const venue =
      "Riverside Community Arts Center, Building B, 1234 Very Long Street Name, Suite 500, Brooklyn, NY 11215 (entrance on the side street)";
    const { body } = formatExternalRecsSms([rec(venue)]);
    expect(body).toContain(`(${venue.slice(0, 80)})`);
    expect(body).not.toContain("entrance on the side street");
    expect(body).toContain("https://www.meetup.com/nyc-art/events/101/");
    expect(body).toContain('Reply "save 1"');
  });

  it("a whitespace-only venue falls back to the city, not blank parentheses", () => {
    expect(formatExternalRecsSms([rec("   ")]).body).toContain("1. Gallery Night (NYC)");
  });

  it("a venue cannot break onto its own numbered line", () => {
    const { body } = formatExternalRecsSms([rec("Hall\n2. Fake listing")]);
    expect(body).toContain("(Hall 2. Fake listing)");
    expect(body.split("\n")).toHaveLength(2);
  });

  it("control: a short venue is shown as-is", () => {
    expect(formatExternalRecsSms([rec("Central Library")]).body).toContain(
      "1. Gallery Night (Central Library)",
    );
  });
});
