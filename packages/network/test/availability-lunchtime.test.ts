import { describe, expect, it } from "vitest";
import { availabilityTags } from "../src/classify.ts";
describe("availabilityTags lunchtime/dinnertime/after-work", () => {
  it("reads the joined daypart spellings", () => {
    expect(availabilityTags("free Tuesday lunchtime")).toEqual(["afternoon:Tue"]);
    expect(availabilityTags("free Tuesday dinnertime")).toEqual(["evening:Tue"]);
    expect(availabilityTags("free Tuesday after-work")).toEqual(["evening:Tue"]);
    expect(availabilityTags("free Tuesday lunch")).toEqual(["afternoon:Tue"]);
  });
  it("controls: a refused lunchtime is not offered", () => {
    expect(availabilityTags("free Tuesday except lunchtime")).not.toContain("afternoon:Tue");
  });
});
