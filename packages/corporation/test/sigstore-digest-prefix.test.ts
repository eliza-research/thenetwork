import { describe, expect, test } from "vitest";
import { verifySigstoreProvenance } from "../src/model-flywheel.ts";

const digest = "a".repeat(64);
const bundle = (subjectDigestSha256: string) => ({
  rekorLogId: "rekor-123456",
  certificateIssuer: "https://token.actions.githubusercontent.com",
  signature: "s".repeat(32),
  subjectDigestSha256,
});

describe("verifySigstoreProvenance digest spelling", () => {
  test("a sha256:-prefixed digest on either side matches the bare digest", () => {
    expect(verifySigstoreProvenance(bundle(`sha256:${digest}`), digest)).toBe(true);
    expect(verifySigstoreProvenance(bundle(digest), `sha256:${digest}`)).toBe(true);
    expect(verifySigstoreProvenance(bundle(`SHA256:${digest.toUpperCase()}`), digest)).toBe(true);
  });

  test("a different or malformed digest still fails", () => {
    expect(verifySigstoreProvenance(bundle(`sha256:${"b".repeat(64)}`), digest)).toBe(false);
    expect(verifySigstoreProvenance(bundle("sha256:not-hex"), digest)).toBe(false);
    expect(verifySigstoreProvenance(bundle(digest), digest)).toBe(true);
  });
});
