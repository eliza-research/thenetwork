import { describe, expect, test } from "vitest";
import { availabilityTags } from "../src/classify.ts";
describe("availabilityTags any time", () => {
  test("case", () => {
    expect(availabilityTags("free any time Tuesday")).toEqual(["morning:Tue", "afternoon:Tue", "evening:Tue"]);
    expect(availabilityTags("free Tuesday anytime")).toEqual(["morning:Tue", "afternoon:Tue", "evening:Tue"]);
    expect(availabilityTags("free Tuesday evening")).toEqual(["evening:Tue"]);
    expect(availabilityTags("not any time Tuesday")).not.toContain("morning:Tue");
  });
});
