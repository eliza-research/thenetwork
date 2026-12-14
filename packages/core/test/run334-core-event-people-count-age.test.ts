import { describe, expect, test } from "vitest";
import { listedEventMinimumAge } from "../src/public-event-age.ts";

describe("core-event-people-count-age", () => {
  test("core-event-people-count-age", () => {
    expect(listedEventMinimumAge({ title: "Party with 50+ people and 21+ only" })).toBe(21);
    expect(listedEventMinimumAge({ title: "50+ only" })).toBe(50);
  });
});
