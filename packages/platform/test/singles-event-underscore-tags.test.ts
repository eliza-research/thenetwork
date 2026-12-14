import { describe, expect, test } from "vitest";
import { isSinglesEventCandidate } from "../src/external-recs/events.ts";

describe("isSinglesEventCandidate underscore spellings", () => {
  test("reads underscore-joined singles phrases like the spaced forms", () => {
    expect(isSinglesEventCandidate({ title: "Friday social", summary: "Meet new people", tags: ["speed_dating"] })).toBe(true);
    expect(isSinglesEventCandidate({ title: "Friday social", summary: "Meet new people", tags: ["singles_mixer"] })).toBe(true);
    expect(isSinglesEventCandidate({ title: "lock_and_key night", summary: "Meet new people", tags: [] })).toBe(true);
    expect(isSinglesEventCandidate({ title: "pitch_a_friend", summary: "Meet new people", tags: [] })).toBe(true);
    expect(isSinglesEventCandidate({ title: "NYC Singles Speed Dating Night", summary: "Meet singles in SoHo", tags: [] })).toBe(true);
    expect(isSinglesEventCandidate({ title: "NYC React Meetup", summary: "Lightning talks", tags: ["tech_meetup"] })).toBe(false);
    expect(isSinglesEventCandidate({ title: "Singlespeed cycling social", summary: "One gear only", tags: [] })).toBe(false);
  });
});
