import { expect, it } from "vitest";
import { standingIntentDeadline, standingIntentLive } from "../src/standing-intent.ts";

it("a non-finite horizon does not keep an intent live forever", () => {
  const intent = { status: "active" as const, createdAt: 1_000, horizonDays: Number.POSITIVE_INFINITY };
  expect(Number.isNaN(standingIntentDeadline(intent))).toBe(true);
  expect(standingIntentLive(intent, 2_000)).toBe(false);
});
it("an overflowing horizon does not keep an intent live forever", () => {
  expect(standingIntentLive({ status: "active" as const, createdAt: 1_000, horizonDays: 1e308 }, 2_000)).toBe(false);
});
it("a normal horizon still lives until its deadline", () => {
  const intent = { status: "active" as const, createdAt: 1_000, horizonDays: 7 };
  expect(standingIntentLive(intent, 2_000)).toBe(true);
  expect(standingIntentLive(intent, standingIntentDeadline(intent))).toBe(false);
});
