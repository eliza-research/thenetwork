import { expect, test } from "vitest";
import { reviewDeadline } from "../src/projector.ts";

test("a review deadline is kept only when it is a real epoch time", () => {
  const fallback = 1_760_000_000_000;
  for (const bad of [null, undefined, "", true, "abc", 0, -5, Number.NaN]) {
    expect(reviewDeadline(bad, fallback)).toBe(fallback);
  }
  expect(reviewDeadline(fallback + 3_600_000, fallback)).toBe(fallback + 3_600_000);
});
