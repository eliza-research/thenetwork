import { describe, expect, test } from "vitest";
import { verifySigstoreProvenance } from "../src/model-flywheel.ts";

describe("corp-flywheel-sigstore-issuer-host", () => {
  test("corp-flywheel-sigstore-issuer-host", () => {
    const digest = "a".repeat(64); const bundle = { rekorLogId: "rekor-1234", certificateIssuer: "https://", signature: "s".repeat(32), subjectDigestSha256: digest };
    expect(verifySigstoreProvenance(bundle, digest)).toBe(false);
    expect(verifySigstoreProvenance({ ...bundle, certificateIssuer: "https://token.actions.githubusercontent.com" }, digest)).toBe(true);
  });
});
