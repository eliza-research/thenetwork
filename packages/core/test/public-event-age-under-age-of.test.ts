import { describe, expect, it } from "vitest";
import { listedEventMinimumAge } from "../src/public-event-age.ts";

describe("listedEventMinimumAge under-the-age-of phrasing", () => {
  it("reads 'no one/nobody under the age of N' as the stated minimum", () => {
    expect(listedEventMinimumAge({ title: "Rooftop social", description: "No one under the age of 21 admitted." })).toBe(21);
    expect(listedEventMinimumAge({ title: "Gallery night", description: "Nobody under the age of 18." })).toBe(18);
    expect(listedEventMinimumAge({ title: "Rooftop social", description: "No one under the age of twenty-one admitted." })).toBe(21);
  });

  it("reads 'under the age of N not admitted/allowed/permitted' as the stated minimum", () => {
    expect(listedEventMinimumAge({ title: "Rooftop social", description: "Guests under the age of 21 will not be admitted." })).toBe(21);
    expect(listedEventMinimumAge({ title: "Gallery night", description: "Under the age of 18 not permitted." })).toBe(18);
  });

  it("reads 'no entry/admission for anyone under (the age of) N' as the stated minimum", () => {
    expect(listedEventMinimumAge({ title: "Rooftop social", description: "No admission for anyone under 21." })).toBe(21);
    expect(listedEventMinimumAge({ title: "Gallery night", description: "No entry for anyone under the age of 18." })).toBe(18);
  });

  it("does not turn an accompanied-by-adult or free-admission note into a minimum", () => {
    expect(listedEventMinimumAge({ title: "Book club", description: "Anyone under the age of 21 must be accompanied by an adult." })).toBe(0);
    expect(listedEventMinimumAge({ title: "Book club", description: "No one under the age of 21 admitted for free; tickets at the door." })).toBe(0);
    expect(listedEventMinimumAge({ title: "Craft fair", description: "No entry for anyone under 21 inches tall for the ride." })).toBe(0);
  });
});
