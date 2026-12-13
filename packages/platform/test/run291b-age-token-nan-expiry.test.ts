import { describe, expect, it } from "vitest";
import { MemoryAgeAssuranceAdapter, signAgeAssuranceToken } from "../src/age-assurance.ts";

const SECRET = "age-assurance-test-secret";

describe("age assurance token expiry finiteness", () => {
  it("rejects NaN expiry and accepts a live token", async () => {
    const adapter = new MemoryAgeAssuranceAdapter({ clock: { now: () => 1000 }, secret: SECRET });
    const base = {
      tokenId: "ageatt_1", provider: "memory_zero_retention", method: "carrier_telco_age" as const,
      subjectHash: "abc", ageBand: "adult_18_plus" as const, assuranceLevel: "high" as const,
      issuedAtMs: 0, expiresAtMs: 2000, nonce: "nonce-1",
    };
    const nanToken = signAgeAssuranceToken({ ...base, expiresAtMs: NaN }, SECRET);
    expect((await adapter.verifyToken(nanToken)).ok).toBe(false);
    const live = signAgeAssuranceToken(base, SECRET);
    expect((await adapter.verifyToken(live)).ok).toBe(true);
  });
});
