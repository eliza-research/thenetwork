import { describe, expect, test } from "vitest";
import { listedEventMinimumAge } from "../src/public-event-age.ts";

describe("core-event-age-cap", () => {
  test("core-event-age-cap", () => {
    expect(listedEventMinimumAge({ title: "300+ expected at the fair" })).toBe(0);
    expect(listedEventMinimumAge({ title: "21+ only" })).toBe(21);
  });
});
