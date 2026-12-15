import { describe, expect, test } from "vitest";
import { listedEventMinimumAge } from "../src/public-event-age.ts";

describe("core-event-age-spelled-under", () => {
  test("core-event-age-spelled-under", () => {
    { expect(listedEventMinimumAge({ title: "Gallery night, no one under eighteen" })).toBe(18); expect(listedEventMinimumAge({ title: "Wine cellar tour, nobody under twenty-one" })).toBe(21); }
    { expect(listedEventMinimumAge({ title: "Eighteen and older welcome" })).toBe(18); expect(listedEventMinimumAge({ title: "Family picnic, all ages" })).toBe(0); }
  });
  test("run349 follow-up", () => {
    expect(listedEventMinimumAge({ title: "Gallery night, under eighteen not admitted" })).toBe(18);
    expect(listedEventMinimumAge({ title: "Wine cellar tour, under twenty-one never admitted" })).toBe(21);
    expect(listedEventMinimumAge({ title: "Family picnic, no one under eighteen will be turned away" })).toBe(0);
  });
});
