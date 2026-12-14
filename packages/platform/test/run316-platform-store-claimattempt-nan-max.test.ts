import { describe, expect, test } from "vitest";
import { MemoryPeopleStore } from "../src/store.ts";

describe("platform-store-claimattempt-nan-max", () => {
  test("platform-store-claimattempt-nan-max", () => {
    const s = new MemoryPeopleStore();
    const id = await s.putChallenge({ app: "slop", e164: "+12125550101", provider: "dev", providerRef: null, codeHash: "h", attempts: 99, createdAt: 0, expiresAt: 10_000, consumedAt: null });
    await expect(s.claimAttempt(id, Number.NaN, 1000)).resolves.toBe(false);
  });
});
