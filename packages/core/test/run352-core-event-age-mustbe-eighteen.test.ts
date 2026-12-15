import { describe, expect, test } from "vitest";
import { listedEventMinimumAge } from "../src/public-event-age.ts";

describe("core-event-age-mustbe-eighteen", () => {
  test("core-event-age-mustbe-eighteen", () => {
    { expect(listedEventMinimumAge({ title: "Gallery night, must be eighteen to enter" })).toBe(18); expect(listedEventMinimumAge({ title: "Must be at least eighteen to attend" })).toBe(18); }
    { expect(listedEventMinimumAge({ title: "Gallery night, all welcome" })).toBe(0); expect(listedEventMinimumAge({ title: "Eighteen and older" })).toBe(18); }
    { expect(listedEventMinimumAge({ title: "Must be over eighteen to enter" })).toBe(19); expect(listedEventMinimumAge({ title: "Must be over twenty-one to attend" })).toBe(22); }
  });
});
