import { describe, expect, test } from "vitest";
import { verifySigstoreProvenance } from "../src/model-flywheel.ts";

describe("Sigstore issuer allowlist", () => {
  test("rejects bare and unknown issuers, accepts GitHub Actions", () => {
    const digest = "a".repeat(64);
    const bundle = {
      rekorLogId: "rekor-123456",
      signature: "s".repeat(32),
      subjectDigestSha256: digest,
    };
    expect(verifySigstoreProvenance({ ...bundle, certificateIssuer: "https://" }, digest)).toBe(false);
    expect(verifySigstoreProvenance({ ...bundle, certificateIssuer: "https://evil.example" }, digest)).toBe(false);
    expect(verifySigstoreProvenance({ ...bundle, certificateIssuer: "https://token.actions.githubusercontent.com" }, digest)).toBe(true);
  });
});
