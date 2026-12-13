import { describe, expect, test } from "vitest";
import { digestJitter } from "../src/attention.ts";
import { DEFAULT_ATTENTION } from "../src/config.ts";

describe("digestJitter non-finite spread", () => {
  test("Infinity and NaN spreads degrade to zero jitter", () => {
    const memberId = "member-1" as never;
    const inf = { ...DEFAULT_ATTENTION, digest: { ...DEFAULT_ATTENTION.digest, spreadMinutes: Infinity } };
    const nan = { ...DEFAULT_ATTENTION, digest: { ...DEFAULT_ATTENTION.digest, spreadMinutes: NaN } };
    expect(digestJitter(memberId, inf)).toBe(0);
    expect(digestJitter(memberId, nan)).toBe(0);
    expect(digestJitter(memberId)).toBeGreaterThanOrEqual(0);
    expect(digestJitter(memberId)).toBeLessThan(DEFAULT_ATTENTION.digest.spreadMinutes * 60_000);
  });
});
