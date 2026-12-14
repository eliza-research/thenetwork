import { describe, expect, test } from "vitest";
import { handleAgeAssuranceRequest } from "../src/services/age-assurance.ts";

describe("mock-age-verify-token-shape", () => {
  test("mock-age-verify-token-shape", () => {
    const ctx = { registry: { clock: { now: () => 1000 }, nextId: () => "id1" }, state: { ageAssurance: { attestations: new Map(), consumedNonces: new Set(), rejectedBiometricPayloads: 0 } } } as never;
    const verify = (token: unknown) => handleAgeAssuranceRequest(ctx, new Request("http://mock.local/mock/age-assurance/verify", { method: "POST", body: JSON.stringify({ token }) }), new URL("http://mock.local/mock/age-assurance/verify"));
    await expect((await verify({ signature: "x" }))?.response.status).toBe(400);
    await expect((await verify({ signature: "x", nonce: "n1", ageBand: "adult_18_plus", issuedAtMs: 0, expiresAtMs: 2000 }))?.response.status).toBe(401);
  });
});
