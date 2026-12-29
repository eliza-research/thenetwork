import { expect, it } from "vitest";
import { visibleProfiles } from "../src/apps/love/visible.ts";

const rangeOf = (tag: string) => visibleProfiles({
  now: 0, presence: [], facets: [{ memberId: "a", kind: "preference", tags: [tag] }],
  members: [{ id: "a", name: "A", age: 30, homeCity: "nyc", prefs: { romanceOptIn: true } }],
} as never).get("a" as never)?.ageRange;

it("a non-finite stated age range reads as unknown, not as a range everyone passes", () => {
  expect(rangeOf("romance:age:abc-def")).toBeUndefined();
  expect(rangeOf("romance:age:25-Infinity")).toBeUndefined();
  expect(rangeOf("romance:age:25-35")).toEqual([25, 35]);
});
