import { describe, expect, test } from "vitest";
import { availabilityTags } from "../src/classify.ts";
describe("availabilityTags all day", () => {
  test("all day on a weekday gives every daypart, a named part still wins alone", () => {
    expect(availabilityTags("free all day Tuesday")).toEqual(["morning:Tue", "afternoon:Tue", "evening:Tue"]);
    expect(availabilityTags("free Tuesday all day")).toEqual(["morning:Tue", "afternoon:Tue", "evening:Tue"]);
    expect(availabilityTags("free Tuesday evening")).toEqual(["evening:Tue"]);
    expect(availabilityTags("not free all day Tuesday")).not.toContain("morning:Tue");
  });
});
