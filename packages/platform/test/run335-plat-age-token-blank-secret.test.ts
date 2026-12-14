import { describe, expect, test } from "vitest";
import { signAgeAssuranceToken, verifyAgeAssuranceSignature } from "../src/age-assurance.ts";

describe("plat-age-token-blank-secret", () => {
  test("plat-age-token-blank-secret", () => {
    const unsigned = { tokenId: "t1", provider: "p", method: "m", subjectHash: "h", ageBand: "adult_18_plus", assuranceLevel: "high", issuedAtMs: 1, expiresAtMs: 2, nonce: "n" } as never;
    expect(() => signAgeAssuranceToken(unsigned, "   ")).toThrow(/real signing secret/);
    const signed = signAgeAssuranceToken(unsigned, "secret"); expect(verifyAgeAssuranceSignature(signed, "secret")).toBe(true); expect(verifyAgeAssuranceSignature(signed, "   ")).toBe(false);
  });
});
