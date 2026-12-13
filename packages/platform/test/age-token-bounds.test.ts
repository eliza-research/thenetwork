import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { MemoryAgeAssuranceAdapter, signAgeAssuranceToken } from "../src/age-assurance.ts";

const SECRET = "test-secret-at-least-16-chars";
const NOW = Date.UTC(2026, 10, 1, 14, 0, 0);
const adapter = () => new MemoryAgeAssuranceAdapter({ clock: new SimClock(NOW), secret: SECRET });
const token = (over: Record<string, unknown>) => signAgeAssuranceToken({
  tokenId: "ageatt_1", provider: "memory_zero_retention", method: "yoti_kid_zero_storage",
  subjectHash: "abc", ageBand: "adult_18_plus", assuranceLevel: "high",
  issuedAtMs: NOW, expiresAtMs: NOW + 60_000, nonce: `n-${Math.random()}`, ...over,
} as never, SECRET);

describe("age-assurance token bounds", () => {
  test("non-finite expiry, unknown band and foreign provider fail closed", async () => {
    expect((await adapter().verifyToken(token({ expiresAtMs: NaN }))).ok).toBe(false);
    expect((await adapter().verifyToken(token({ ageBand: "adult-ish" }))).canJoinPlatform).toBe(false);
    expect((await adapter().verifyToken(token({ provider: "other_provider" }))).ok).toBe(false);
  });
  test("a well-formed token still verifies", async () => {
    const res = await adapter().verifyToken(token({}));
    expect(res.ok).toBe(true);
    expect(res.canBeAdultMatched).toBe(true);
  });
});
