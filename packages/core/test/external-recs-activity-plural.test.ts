import { describe, expect, test } from "vitest";
import { DAY, HOUR } from "../src/clock.ts";
import { rankExternalRecs, type ExternalRecommendation } from "../src/externalRecs.ts";
import type { MemberRedLines } from "../src/redLines.ts";
import { fromLocal } from "../src/time.ts";

const NOW = fromLocal(2026, 11, 16, 12, "America/New_York");

function makeRec(overrides: Partial<ExternalRecommendation> = {}): ExternalRecommendation {
  return {
    id: "rec_1",
    provider: "luma",
    kind: "ExtPublicEvent",
    domain: "friendship",
    city: "nyc",
    title: "East Village Jazz and Coffee Meetup",
    summary: "Small friendly jazz and coffee hang in East Village.",
    url: "https://lu.ma/ev-jazz-coffee",
    venue: "East Village",
    startsAt: fromLocal(2026, 11, 19, 14, "America/New_York"),
    priceCents: 0,
    audienceCeiling: "AudienceAdult18",
    vettedAllAges: false,
    tags: ["jazz", "coffee", "luma"],
    attribution: "Found outside The Network",
    simHashHex: "0000000000000001",
    fetchedAt: NOW - HOUR,
    expiresAt: NOW + 7 * DAY,
    ...overrides,
  };
}

const ids = (recs: ExternalRecommendation[], redLines: Partial<MemberRedLines>) =>
  rankExternalRecs(recs, { city: "nyc", age: 29, redLines }, NOW).map(r => r.rec.id);

describe("rankExternalRecs activity red lines read plural listings", () => {
  test("plural alcohol listings are drinks for strict-sober and non-drinker members", () => {
    const recs = [
      makeRec({ id: "cocktails", title: "Cocktails and Conversation", summary: "A social evening downtown." }),
      makeRec({ id: "breweries", title: "Breweries and Taprooms Tour", summary: "A guided afternoon outing." }),
      makeRec({ id: "happy_hours", title: "Happy Hours Mixer", summary: "Meet new people after work." }),
      makeRec({ id: "open_bars", title: "Open Bars Social", summary: "A hosted social evening." }),
      makeRec({ id: "singular", title: "Cocktail Bar Social", summary: "A hosted social evening." }),
      makeRec({ id: "coffee", title: "Jazz and Coffee Meetup", summary: "A friendly daytime hang." }),
    ];
    expect(ids(recs, { strictSober: true })).toEqual(["coffee"]);
    expect(ids(recs, { nonDrinker: true })).toEqual(["coffee"]);
  });

  test("plural hike listings are hikes for low-walking members", () => {
    const recs = [
      makeRec({ id: "hikes", title: "Sunrise Hikes Club", summary: "Weekly group outing." }),
      makeRec({ id: "walks", title: "Long Walks in the Park", summary: "Weekly group outing." }),
      makeRec({ id: "trail_runs", title: "Trail Runs Weekly", summary: "Weekly group outing." }),
      makeRec({ id: "book", title: "Book Club Social", summary: "A friendly daytime hang." }),
    ];
    expect(ids(recs, { lowWalking: true })).toEqual(["book"]);
  });

  test("plural loud listings are live music for low-noise members", () => {
    const recs = [
      makeRec({ id: "concerts", title: "Concerts in the Park", summary: "An afternoon of music." }),
      makeRec({ id: "nightclubs", title: "Nightclubs and DJ Sets", summary: "A hosted social evening." }),
      makeRec({ id: "comedy_clubs", title: "Comedy Clubs Night", summary: "A hosted social evening." }),
      makeRec({ id: "coffee", title: "Jazz and Coffee Meetup", summary: "A friendly daytime hang." }),
    ];
    expect(ids(recs, { lowNoiseRequired: true })).toEqual(["coffee"]);
  });
});
