import { describe, expect, test } from "vitest";
import { verifySigstoreProvenance } from "../src/model-flywheel.ts";

describe("corp-sigstore-issuer-fragment", () => {
  test("corp-sigstore-issuer-fragment", () => {
    const digest = "a".repeat(64);
    const bundle = (certificateIssuer: string) => ({ rekorLogId: "log-12345", certificateIssuer, signature: "s".repeat(32), subjectDigestSha256: digest });
    expect(verifySigstoreProvenance(bundle("https://issuer.example#frag"), digest)).toBe(false);
    expect(verifySigstoreProvenance(bundle("https://issuer.example?x=1"), digest)).toBe(false);
    expect(verifySigstoreProvenance(bundle("https://issuer.example"), digest)).toBe(true);
  });
  test("run349 follow-up", () => {
    const digest = "a".repeat(64);
    const bundle = (certificateIssuer: string) => ({ rekorLogId: "log-12345", certificateIssuer, signature: "s".repeat(32), subjectDigestSha256: digest });
    expect(verifySigstoreProvenance(bundle("https://expected.example@attacker.example"), digest)).toBe(false);
    expect(verifySigstoreProvenance(bundle("https://issuer.example\\@attacker.example"), digest)).toBe(false);
    expect(verifySigstoreProvenance(bundle("https://issuer.example/path"), digest)).toBe(true);
  });
});
