import { describe, expect, test } from "vitest";
import { verifySigstoreProvenance } from "../src/model-flywheel.ts";
describe("model flywheel provenance fields", () => {
  test("bare https issuer does not verify", () => {
    const digest = "a".repeat(64);
    const bundle = { rekorLogId: "12345678", certificateIssuer: "https://", signature: "s".repeat(16), subjectDigestSha256: digest };
    expect(verifySigstoreProvenance(bundle, digest)).toBe(false);
    expect(verifySigstoreProvenance({ ...bundle, certificateIssuer: "https://token.actions.githubusercontent.com" }, digest)).toBe(true);
  });
});
