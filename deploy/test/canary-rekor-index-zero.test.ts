import { describe, expect, test } from "vitest";
import { verifyBuildProvenance } from "../canary-controller.ts";

const sha = "a".repeat(40);
const digest = "b".repeat(64);
const provenance = (rekorLogIndex: number) => ({
  slsaLevel: 3,
  builderId: "https://github.com/actions/runner/github-hosted",
  commitSha: sha,
  artifactDigestSha256: digest,
  sigstoreBundleHash: "c".repeat(64),
  rekorLogIndex,
});

describe("verifyBuildProvenance Rekor index", () => {
  test("the first log entry verifies", () => {
    expect(verifyBuildProvenance(provenance(0), sha, digest)).toMatchObject({ ok: true, code: "PROVENANCE_VERIFIED" });
    expect(verifyBuildProvenance(provenance(1), sha, digest).ok).toBe(true);
  });

  test("negative and fractional indexes stay refused", () => {
    expect(verifyBuildProvenance(provenance(-1), sha, digest)).toMatchObject({ ok: false, code: "SIGSTORE_ATTESTATION_INVALID" });
    expect(verifyBuildProvenance(provenance(1.5), sha, digest).ok).toBe(false);
    expect(verifyBuildProvenance(provenance(NaN), sha, digest).ok).toBe(false);
  });
});
