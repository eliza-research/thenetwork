import { describe, expect, test } from "vitest";
import { screenExternalRecommendation } from "../src/externalRecs.ts";
describe("screenExternalRecommendation tags", () => {
  const now = 1_760_000_000_000;
  const clock = { now: () => now } as never;
  const candidate = {
    id: "rec_parks_01", provider: "municipal_opendata", kind: "ExtPublicMunicipalEvent",
    domain: "friendship", title: "Saturday Community Sketchbook Walk in Central Park",
    summary: "Free public drawing meetup at the Conservatory Garden fountain, bring your own notebook.",
    url: "https://www.nycgovparks.org/events/2026/11/sketch-walk",
    venue: "Central Park Conservatory Garden", tags: ["art_type:illustration"], vettedAllAges: true,
  } as never;
  const screen = (extra: object, opts?: object) =>
    screenExternalRecommendation({ ...(candidate as object), ...extra } as never, "nyc", clock, opts as never);
  test("padded duplicates collapse to one trimmed tag", () => {
    const out = screen({ tags: [" chess ", "chess", " yoga"] });
    expect(out.ok && out.rec.tags).toEqual(["chess", "yoga"]);
  });
});
