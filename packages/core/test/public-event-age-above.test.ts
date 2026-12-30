import { describe, expect, it } from "vitest";
import { listedEventMinimumAge } from "../src/public-event-age.ts";

describe("listedEventMinimumAge above form", () => {
  it("reads above-N admission gates like the over-N forms", () => {
    expect(listedEventMinimumAge({ title: "Rooftop social", description: "Above 21 only." })).toBe(21);
    expect(listedEventMinimumAge({ title: "Rooftop social", description: "Above 21 welcome." })).toBe(21);
    expect(listedEventMinimumAge({ title: "Gallery night", description: "Above 18 admitted." })).toBe(18);
    expect(listedEventMinimumAge({ title: "Rooftop social", description: "Above-21s only." })).toBe(21);
    expect(listedEventMinimumAge({ title: "Rooftop social", description: "Over 21 only." })).toBe(21);
    expect(listedEventMinimumAge({ title: "Rooftop social", description: "Strictly above 21." })).toBe(21);
    expect(listedEventMinimumAge({ title: "Gallery night", description: "Strictly above 18." })).toBe(18);
    expect(listedEventMinimumAge({ title: "Rooftop social", description: "Strictly over 21." })).toBe(21);
    expect(listedEventMinimumAge({ title: "Rooftop social", description: "Above 21." })).toBe(21);
    expect(listedEventMinimumAge({ title: "Rooftop social", description: "Over 21." })).toBe(21);
    expect(listedEventMinimumAge({ title: "Gallery night", description: "Doors at 7. Above 18!" })).toBe(18);
  });

  it("does not read an above-N quantity as an age", () => {
    expect(listedEventMinimumAge({ title: "Craft market", description: "Above 50 stalls expected." })).toBe(0);
    expect(listedEventMinimumAge({ title: "Book club", description: "Above 21 people attended last year." })).toBe(0);
    expect(listedEventMinimumAge({ title: "Saturday run", description: "Temperatures above 21 degrees." })).toBe(0);
    expect(listedEventMinimumAge({ title: "Craft market", description: "Strictly above 21 stalls expected." })).toBe(0);
    expect(listedEventMinimumAge({ title: "Saturday run", description: "Temperatures above 21." })).toBe(0);
    expect(listedEventMinimumAge({ title: "Saturday run", description: "Forecast: above 21." })).toBe(0);
  });
});
