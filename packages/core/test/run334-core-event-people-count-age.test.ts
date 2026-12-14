import { describe, expect, test } from "vitest";
import { listedEventMinimumAge } from "../src/public-event-age.ts";

describe("core-event-people-count-age", () => {
  test("core-event-people-count-age", () => {
    expect(listedEventMinimumAge({ title: "Party with 50+ people and 21+ only" })).toBe(21);
    expect(listedEventMinimumAge({ title: "50+ only" })).toBe(50); expect(listedEventMinimumAge({ title: "30+ participants" })).toBe(0); expect(listedEventMinimumAge({ title: "200+ seats" })).toBe(0); expect(listedEventMinimumAge({ title: "21 plus people" })).toBe(0); expect(listedEventMinimumAge({ title: "18+ attendees" })).toBe(0); expect(listedEventMinimumAge({ title: "21 plus only" })).toBe(21);
  });
});
