import { describe, expect, test } from "vitest";
import { listedEventMinimumAge } from "../src/public-event-age.ts";

describe("core-event-age-yearold-range", () => {
  test("core-event-age-yearold-range", () => {
    expect(listedEventMinimumAge({ title: "Youth social for 16-18 year olds" })).toBe(16);
    expect(listedEventMinimumAge({ title: "Gallery night, ages 21-30" })).toBe(21);
    expect(listedEventMinimumAge({ title: "Open mic, all welcome" })).toBe(0);
  });
});
