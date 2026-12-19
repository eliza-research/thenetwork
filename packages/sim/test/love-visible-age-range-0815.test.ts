import { describe, expect, test } from "vitest";
import { visibleProfiles } from "../src/apps/love/visible.ts";

const profileWithAgeTag = (tag: string) => {
  const snapshot = {
    now: 0,
    members: [{ id: "member_1", name: "A", age: 30, state: "open", homeCity: "nyc", prefs: { romanceOptIn: true } }],
    facets: [{ memberId: "member_1", kind: "preference", tags: [tag], scope: "agent_private" }],
    presence: [],
  } as never;
  return visibleProfiles(snapshot).get("member_1" as never)!;
};

describe("visibleProfiles stated age range", () => {
  test("a well-formed range is read as stated", () => {
    expect(profileWithAgeTag("romance:age:25-35").ageRange).toEqual([25, 35]);
  });

  test("a malformed or inverted range is unknown, never open-ended", () => {
    expect(profileWithAgeTag("romance:age:25").ageRange).toBeUndefined();
    expect(profileWithAgeTag("romance:age:35-25").ageRange).toBeUndefined();
    expect(profileWithAgeTag("romance:age:abc-def").ageRange).toBeUndefined();
    expect(profileWithAgeTag("romance:age:-30").ageRange).toBeUndefined();
  });
});
