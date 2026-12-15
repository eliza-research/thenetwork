import { describe, expect, test } from "vitest";
import { verifySigstoreProvenance } from "../src/model-flywheel.ts";

describe("corp-sigstore-issuer-credentials", () => {
  test("corp-sigstore-issuer-credentials", () => {
    const digest = "a".repeat(64);
    const bundle = (certificateIssuer: string) => ({ rekorLogId: "12345678", certificateIssuer, signature: "s".repeat(16), subjectDigestSha256: digest });
    expect(verifySigstoreProvenance(bundle("https://token.actions.githubusercontent.com"), digest)).toBe(true);
    expect(verifySigstoreProvenance(bundle("https://user:pass@token.actions.githubusercontent.com"), digest)).toBe(false);
    expect(verifySigstoreProvenance(bundle("https://"), digest)).toBe(false);
  });
});
