import { expect, it } from "vitest";
import { visibleProfiles } from "../src/apps/love/visible.ts";

const profileOf = (tag: string) => visibleProfiles({
  now: 0, presence: [], facets: [{ memberId: "a", kind: "preference", tags: [tag] }],
  members: [{ id: "a", name: "A", age: 30, homeCity: "nyc", prefs: { romanceOptIn: true } }],
} as never).get("a" as never);

it("an infinite or negative love distance limit fails closed, not open", () => {
  expect(profileOf("love:max_miles:Infinity")?.maxMiles).toBe(0);
  expect(profileOf("love:max_miles:-5")?.maxMiles).toBe(0);
  expect(profileOf("love:max_miles:0")?.maxMiles).toBe(0);
  expect(profileOf("love:max_miles:10")?.maxMiles).toBe(10);
  expect(profileOf("love:scope:radius:Infinity")?.scope).toEqual({ mode: "radius", zip: "", miles: 0 });
});
