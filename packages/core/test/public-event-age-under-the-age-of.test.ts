import { describe, expect, it } from "vitest";
import { listedEventMinimumAge } from "../src/public-event-age.ts";

describe("listedEventMinimumAge 'under the age of' form", () => {
  it("reads the long form like 'no one under N'", () => {
    expect(listedEventMinimumAge({ title: "Rooftop social", description: "No one under 21." })).toBe(21);
    expect(listedEventMinimumAge({ title: "Rooftop social", description: "No one under the age of 21." })).toBe(21);
    expect(listedEventMinimumAge({ title: "Gallery night", description: "Nobody under the age of 18." })).toBe(18);
    expect(listedEventMinimumAge({ title: "Gallery night", description: "Guests under the age of 21 will not be admitted." })).toBe(21);
  });

  it("does not read a child price as a minimum age", () => {
    expect(listedEventMinimumAge({ title: "Family brunch", description: "Kids under the age of 12 eat free." })).toBe(0);
    expect(listedEventMinimumAge({ title: "Gallery night, all ages" })).toBe(0);
  });
});
