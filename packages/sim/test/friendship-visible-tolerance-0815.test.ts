import { describe, expect, test } from "vitest";
import { visibleProfiles } from "../src/apps/friendship/visible.ts";

const profileWithTravelTag = (tag: string) => {
  const snapshot = {
    now: 0,
    members: [{ id: "member_1", age: 30, homeCity: "nyc" }],
    facets: [{ memberId: "member_1", kind: "preference", tags: [tag] }],
    presence: [],
    safetyHolds: [],
    feedback: [],
  } as never;
  return visibleProfiles(snapshot).get("member_1" as never)!;
};

describe("visibleProfiles stated travel tolerance", () => {
  test("a stated zero tolerance stays zero", () => {
    expect(profileWithTravelTag("friendship:max_travel:0").tolerance).toBe(0);
    expect(profileWithTravelTag("friendship:max_travel:25").tolerance).toBe(25);
  });

  test("an unusable tolerance falls back to the default", () => {
    expect(profileWithTravelTag("friendship:max_travel:-10").tolerance).toBe(40);
    expect(profileWithTravelTag("friendship:max_travel:abc").tolerance).toBe(40);
    expect(profileWithTravelTag("friendship:max_travel:").tolerance).toBe(40);
  });
});
