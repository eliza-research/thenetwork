import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import { ModelFlywheelEngine } from "../src/model-flywheel.ts";
describe("ModelFlywheelEngine checkpoint/soak trimming", () => {
  test("padded ids start, record and read back a soak", () => {
    const engine = new ModelFlywheelEngine();
    const sha = createHash("sha256").update("model.safetensors").digest("hex");
    const registered = engine.registerModelCheckpoint({
      checkpointId: "ckpt1", modelName: "adult-sft", baseLicense: "Apache-2.0",
      artifactFormat: "model.safetensors", sha256Digest: sha,
      sigstoreBundle: {
        rekorLogId: "rekor-2026-11-20-entry-9918273645",
        certificateIssuer: "https://token.actions.githubusercontent.com",
        signature: "sigstore_cosign_verified_bundle_signature_v1",
        subjectDigestSha256: sha,
      },
      ab2013Manifest: {
        schemaVersion: "ca-ab-2013-v1", manifestId: "man1", datasetName: "adult-sft-data",
        generatedAtIso: "2026-11-20T12:00:00.000Z", sources: ["synthetic"],
        intendedPurpose: "adult assistant fine-tune", dataPointCount: 2,
        containsPersonalInformation: false, containsMinorData: false,
        containsPrivateDmData: false, containsClosedLabCot: false, piiScrubbed: true,
        syntheticDataUsed: true, dpEpsilonSpent: 0,
        collectionStartIso: "2026-11-20T12:00:00.000Z", collectionEndIso: "2026-11-20T14:00:00.000Z",
        copyrightAndLicensingNote: "synthetic data", manifestSha256: sha,
      },
    });
    expect(registered.ok).toBe(true);
    expect(engine.getCheckpoint(" ckpt1 ")?.checkpointId).toBe("ckpt1");
    const soak = engine.startShadowSoak({ soakId: "soak1", checkpointId: " ckpt1 " });
    expect(soak.ok).toBe(true);
    expect(engine.recordShadowSoakRegression({ soakId: " soak1 ", explicitElapsedHours: 1 }).ok).toBe(true);
    expect(engine.getShadowSoak(" soak1 ")?.soakId).toBe("soak1");
  });
});
