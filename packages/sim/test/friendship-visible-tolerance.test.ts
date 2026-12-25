import { expect, it } from "vitest";
import { visibleProfiles } from "../src/apps/friendship/visible.ts";

const tolOf = (tag: string) => visibleProfiles({
  now: 0, members: [{ id: "a", age: 30, homeCity: "nyc" }], presence: [], safetyHolds: [], feedback: [],
  facets: [{ memberId: "a", kind: "preference", tags: [tag] }],
} as never).get("a" as never)?.tolerance;

it("a negative or infinite travel tolerance reads as the default", () => {
  expect(tolOf("friendship:max_travel:-5")).toBe(40);
  expect(tolOf("friendship:max_travel:Infinity")).toBe(40);
  expect(tolOf("friendship:max_travel:0")).toBe(0);
  expect(tolOf("friendship:max_travel:30")).toBe(30);
});
