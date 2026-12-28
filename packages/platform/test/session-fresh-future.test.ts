import { describe, expect, test } from "vitest";
import { SessionService } from "../src/sessions.ts";

const NOW = Date.UTC(2026, 10, 2, 14, 0, 0);
const DAY = 86_400_000;
const service = new SessionService({} as never, {
  secret: "test-secret", phoneHash: (e164: string) => e164, now: () => NOW,
});
const freshAt = (startedAt: number) => service.fresh({ startedAt } as never);

describe("SessionService.fresh bounds", () => {
  test("a future startedAt is not fresh", () => {
    expect(freshAt(NOW + 365 * DAY)).toBe(false);
    expect(freshAt(NOW + 60_000)).toBe(false);
    expect(freshAt(NaN)).toBe(false);
  });

  test("a recent login is fresh and an old one is not", () => {
    expect(freshAt(NOW)).toBe(true);
    expect(freshAt(NOW - 5 * 60_000)).toBe(true);
    expect(freshAt(NOW - DAY)).toBe(false);
  });
});
