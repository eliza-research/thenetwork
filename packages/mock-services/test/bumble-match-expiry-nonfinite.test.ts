import { expect, test } from "vitest";
import { isBumbleMatchExpired } from "../src/services/dating.ts";
import type { SeedDatingMatch } from "../src/seeds/types.ts";

const match = (expiresAtMs?: number): SeedDatingMatch => ({
  id: "m1", app: "bumble", profileId: "p1", matchedAtMs: 0, expiresAtMs,
  unmatched: false, reported: false, messages: [],
});

test("a bumble match with an unreadable expiry or clock is expired, not open forever", () => {
  expect(isBumbleMatchExpired(match(Number.NaN), 1000)).toBe(true);
  expect(isBumbleMatchExpired(match(2000), Number.NaN)).toBe(true);
  expect(isBumbleMatchExpired(match(2000), 1000)).toBe(false);
  expect(isBumbleMatchExpired(match(2000), 2000)).toBe(true);
});
