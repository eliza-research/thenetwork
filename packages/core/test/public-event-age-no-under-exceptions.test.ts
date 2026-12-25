import { describe, expect, it } from "vitest";
import { listedEventMinimumAge } from "../src/public-event-age.ts";

describe("listedEventMinimumAge no-under exceptions", () => {
  it("does not read a height limit as a minimum age", () => {
    expect(listedEventMinimumAge({ title: "Roller Coaster", description: "No under 48 inches allowed" })).toBe(0);
    expect(listedEventMinimumAge({ title: "Roller Coaster", description: "No one under 48 inches allowed" })).toBe(0);
  });

  it("does not read free admission as a minimum age", () => {
    expect(listedEventMinimumAge({ title: "Community Dinner", description: "No under-21s admitted free" })).toBe(0);
    expect(listedEventMinimumAge({ title: "Community Dinner", description: "No one under 21 admitted free" })).toBe(0);
    expect(listedEventMinimumAge({ title: "Community Dinner", description: "No under-21s get in free" })).toBe(0);
    expect(listedEventMinimumAge({ title: "Community Dinner", description: "No under-21s get in for free" })).toBe(0);
    expect(listedEventMinimumAge({ title: "Community Dinner", description: "No one under 21 gets in for free" })).toBe(0);
  });

  it("still reads a real no-under gate as a minimum age", () => {
    expect(listedEventMinimumAge({ title: "Rooftop social", description: "No under-21s admitted" })).toBe(21);
    expect(listedEventMinimumAge({ title: "Gallery night", description: "No under 18s" })).toBe(18);
    expect(listedEventMinimumAge({ title: "Rooftop social", description: "No under-21s get in" })).toBe(21);
  });
});
