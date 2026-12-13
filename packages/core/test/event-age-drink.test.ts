import { describe, expect, test } from "vitest";
import { listedEventMinimumAge } from "../src/public-event-age.ts";

describe("listedEventMinimumAge drink gate", () => {
  test("must-be-N-to-drink is a minimum age", () => {
    expect(listedEventMinimumAge({ title: "Rooftop social", description: "Must be 21 to drink." })).toBe(21);
    expect(listedEventMinimumAge({ title: "Tasting", description: "You must be 21 to purchase alcohol." })).toBe(21);
    expect(listedEventMinimumAge({ title: "Picnic", description: "Must be 18 to enter." })).toBe(18);
    expect(listedEventMinimumAge({ title: "Book club", description: "All welcome." })).toBe(0);
  });
});
