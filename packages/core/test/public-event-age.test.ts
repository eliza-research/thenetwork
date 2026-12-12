import { describe, expect, it } from "vitest";
import { listedEventMinimumAge } from "../src/public-event-age.ts";

describe("listedEventMinimumAge phrasing", () => {
  it("reads a minimum age stated with 'is'", () => {
    expect(listedEventMinimumAge({ title: "Rooftop social", description: "Minimum age is 21." })).toBe(21);
    expect(listedEventMinimumAge({ title: "Gallery night", description: "The minimum age is 18 for entry." })).toBe(18);
    expect(listedEventMinimumAge({ title: "Book club", description: "Minimum age: 18" })).toBe(18);
    expect(listedEventMinimumAge({ title: "Gallery night", description: "Minimum age is 18 years." })).toBe(18);
  });

  it("reads 'over the age of' as the stated minimum, like 'must be over'", () => {
    expect(listedEventMinimumAge({ title: "Gallery night", description: "Guests must be over the age of 18." })).toBe(18);
    expect(listedEventMinimumAge({ title: "Rooftop social", description: "Over the age of 21 only." })).toBe(21);
    expect(listedEventMinimumAge({ title: "Gallery night", description: "Above the age of 16 with a guardian." })).toBe(16);
  });

  it("does not read a count of people or things as an age", () => {
    expect(listedEventMinimumAge({ title: "Book club", description: "Over the age of 21 people attended last year." })).toBe(0);
    expect(listedEventMinimumAge({ title: "Book club", description: "Minimum age is 3 books for the reading list." })).toBe(0);
    expect(listedEventMinimumAge({ title: "Saturday Park Run", description: "All-ages 5k along the river" })).toBe(0);
  });

  it("does not read a count after 'N+' as an age", () => {
    expect(listedEventMinimumAge({ title: "Community Dinner — 30+ tickets left" })).toBe(0);
    expect(listedEventMinimumAge({ title: "Craft Market — 50+ items for sale" })).toBe(0);
    expect(listedEventMinimumAge({ title: "Gallery night", description: "25+ dollars at the door." })).toBe(0);
    expect(listedEventMinimumAge({ title: "Charity gala", description: "50+ % of proceeds to charity." })).toBe(0);
    expect(listedEventMinimumAge({ title: "Rooftop Jazz (21+)" })).toBe(21);
    expect(listedEventMinimumAge({ title: "Rooftop social", description: "21+ guests only." })).toBe(21);
  });
});
