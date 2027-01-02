import { describe, expect, it } from "vitest";
import { listedEventMinimumAge } from "../src/public-event-age.ts";

describe("listedEventMinimumAge plus spelling", () => {
  it("reads a non-18/21 minimum age written with plus", () => {
    expect(listedEventMinimumAge({ title: "Teen social 16-plus" })).toBe(16);
    expect(listedEventMinimumAge({ title: "Open mic 16 plus" })).toBe(16);
    expect(listedEventMinimumAge({ title: "Social 25-plus only" })).toBe(25);
    expect(listedEventMinimumAge({ title: "Rooftop Jazz 18 plus" })).toBe(18);
  });
  it("still ignores plus counts that are not ages", () => {
    expect(listedEventMinimumAge({ title: "Street fair with 50 plus vendors" })).toBe(0);
    expect(listedEventMinimumAge({ title: "Fair 50 plus guests" })).toBe(0);
    expect(listedEventMinimumAge({ title: "Dinner $25 plus tax" })).toBe(0);
    expect(listedEventMinimumAge({ title: "Book swap 100 plus books" })).toBe(0);
  });
});
