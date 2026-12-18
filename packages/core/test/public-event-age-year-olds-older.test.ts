import { expect, test } from "vitest";
import { listedEventMinimumAge } from "../src/public-event-age.ts";

test("a year-olds-and-older listing carries its minimum age", () => {
  expect(listedEventMinimumAge({ title: "Social for 16-year-olds and older" })).toBe(16);
  expect(listedEventMinimumAge({ title: "Gallery night for 18-year-olds only" })).toBe(18);
  expect(listedEventMinimumAge({ title: "Open mic, all welcome" })).toBe(0);
});
