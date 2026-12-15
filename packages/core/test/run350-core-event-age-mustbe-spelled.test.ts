import { describe, expect, test } from "vitest";
import { listedEventMinimumAge } from "../src/public-event-age.ts";

describe("core-event-age-mustbe-spelled", () => {
  test("core-event-age-mustbe-spelled", () => {
    { expect(listedEventMinimumAge({ title: "Rooftop night, must be twenty-one to enter" })).toBe(21); expect(listedEventMinimumAge({ title: "Gallery late, must be at least eighteen" })).toBe(18); }
    { expect(listedEventMinimumAge({ title: "Rooftop night, twenty-one and older" })).toBe(21); expect(listedEventMinimumAge({ title: "Gallery late, all welcome" })).toBe(0); }
  });
});
