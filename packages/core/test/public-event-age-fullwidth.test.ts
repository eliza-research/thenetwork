import { describe, expect, test } from "vitest";
import { listedEventMinimumAge } from "../src/public-event-age.ts";

describe("listedEventMinimumAge fullwidth spellings", () => {
  test("fullwidth digits and plus read as the same minimum age", () => {
    expect(listedEventMinimumAge({ title: "Party ２１＋" })).toBe(21);
    expect(listedEventMinimumAge({ title: "Mixer", description: "１８ and older" })).toBe(18);
    expect(listedEventMinimumAge({ title: "Show", description: "minimum age １６" })).toBe(16);
    expect(listedEventMinimumAge({ title: "Camp", description: "ages １６-１８" })).toBe(16);
  });
  test("counts and all-ages listings stay at no minimum", () => {
    expect(listedEventMinimumAge({ title: "Run", description: "１００+ tickets left" })).toBe(0);
    expect(listedEventMinimumAge({ title: "Saturday Park Run", description: "All-ages 5k along the river" })).toBe(0);
    expect(listedEventMinimumAge({ title: "Party 21+" })).toBe(21);
  });
});
