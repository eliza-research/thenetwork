import { expect, test } from "vitest";
import { presentFor } from "../src/network.ts";

const DAY = 86_400_000;
const T = Date.UTC(2027, 0, 1);
const trip = (city: "nyc" | "chicago", from: number, to: number) =>
  ({ memberId: "m0", city, type: "temporary" as const, areas: [], from, to });

test("back-to-back trips to a city jointly cover a window spanning the seam", () => {
  const own = [trip("nyc", T, T + 4 * DAY), trip("nyc", T + 4 * DAY, T + 9 * DAY)];
  expect(presentFor({ homeCity: "chicago" }, own, T + 2 * DAY, T + 6 * DAY, "nyc")).toBe(true);
  // A window extending past the last trip, or across a real gap, is not covered.
  expect(presentFor({ homeCity: "chicago" }, own, T + 2 * DAY, T + 10 * DAY, "nyc")).toBe(false);
  const gapped = [trip("nyc", T, T + 4 * DAY), trip("nyc", T + 5 * DAY, T + 9 * DAY)];
  expect(presentFor({ homeCity: "chicago" }, gapped, T + 2 * DAY, T + 6 * DAY, "nyc")).toBe(false);
});

test("home presence and away trips keep their meaning", () => {
  expect(presentFor({ homeCity: "nyc" }, [], T, T + DAY, "nyc")).toBe(true);
  expect(presentFor({ homeCity: "nyc" }, [trip("chicago", T, T + 2 * DAY)], T, T + DAY, "nyc")).toBe(false);
  const own = [trip("nyc", T, T + 9 * DAY), trip("chicago", T + 3 * DAY, T + 4 * DAY)];
  expect(presentFor({ homeCity: "chicago" }, own, T + 2 * DAY, T + 6 * DAY, "nyc")).toBe(false);
});
