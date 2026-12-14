import { expect, test } from "vitest";
import { nextLocalHour } from "../src/time.ts";

test("nextLocalHour returns the next exact local hour after the target minute has begun", () => {
  const exact = Date.parse("2026-12-14T13:00:00.000Z"); // 08:00 in New York.
  const nextDay = Date.parse("2026-12-15T13:00:00.000Z");

  expect(nextLocalHour(exact - 1, "nyc", 8)).toBe(exact);
  expect(nextLocalHour(exact, "nyc", 8)).toBe(exact);
  expect(nextLocalHour(exact + 30_000, "nyc", 8)).toBe(nextDay);
  expect(nextLocalHour(exact + 60_000, "nyc", 8)).toBe(nextDay);
});
