import { describe, expect, test } from "vitest";
import { signAgeAssuranceToken, verifyAgeAssuranceSignature } from "../src/age-assurance.ts";

describe("plat-age-sign-blank-secret", () => {
  test("plat-age-sign-blank-secret", () => {
    const unsigned = { tokenId: "t1", provider: "p", method: "id", subjectHash: "h", ageBand: "adult_18_plus", assuranceLevel: "high", issuedAtMs: 1000, expiresAtMs: 2000, nonce: "n" }; expect(() => signAgeAssuranceToken(unsigned as never, "  ")).toThrow(); expect(() => signAgeAssuranceToken({ ...unsigned, expiresAtMs: 500 } as never, "secret")).toThrow();
    const unsigned2 = { tokenId: "t1", provider: "p", method: "id", subjectHash: "h", ageBand: "adult_18_plus", assuranceLevel: "high", issuedAtMs: 1000, expiresAtMs: 2000, nonce: "n" }; const token = signAgeAssuranceToken(unsigned2 as never, "secret"); expect(verifyAgeAssuranceSignature(token, "secret")).toBe(true);
  });
});
