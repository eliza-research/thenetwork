import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { Rng } from "../../core/src/rng.ts";
import type { TrajectorySpan } from "../../core/src/trajectory/types.ts";
import { ModelFlywheelEngine } from "../src/model-flywheel.ts";

const START_MS = Date.UTC(2026, 10, 20, 12, 0, 0);

function makeSpan(personId: string, traceId: string): TrajectorySpan {
  return {
    schemaVersion: 1,
    traceId,
    spanId: `${traceId}_sp`,
    app: "ntwrk",
    city: "nyc",
    kind: "turn",
    name: "coordination_outcome",
    startedAt: START_MS,
    durationMs: 320,
    personId,
    isMinor: false,
    status: "ok",
  };
}

async function ingest(engine: ModelFlywheelEngine, personId: string, traceId: string) {
  return engine.ingestTrajectorySpan({
    span: makeSpan(personId, traceId),
    memberAge: 29,
    explicitOptIn: true,
    sourceKind: "OptInFirstPartyAdult",
  });
}

describe("ModelFlywheelEngine auto-generated ids never overwrite existing records", () => {
  it("ingest without a keyId does not steal another member's explicitly registered key", async () => {
    const engine = new ModelFlywheelEngine({ clock: new SimClock(START_MS), rng: new Rng("fw-auto-ingest") });

    const explicit = await engine.registerAdultKey("adult_a", 29, "fw_key_1");
    expect(explicit.ok).toBe(true);

    const ing = await ingest(engine, "adult_b", "t_b");
    expect(ing.ok).toBe(true);
    if (!ing.ok) return;
    expect(ing.record.keyId).not.toBe("fw_key_1");
    expect(engine.getKey("fw_key_1")?.memberId).toBe("adult_a");
    expect(engine.listKeys("adult_a")).toHaveLength(1);
    expect(engine.listKeys("adult_b")).toHaveLength(1);
    expect(engine.verifyInvariants()).toBe(true);
  });

  it("a generated manifest id does not overwrite an explicit manifest, and a duplicate explicit id is rejected", async () => {
    const engine = new ModelFlywheelEngine({ clock: new SimClock(START_MS), rng: new Rng("fw-auto-manifest") });
    // Ingest consumes fw_key_1 and fw_rec_2, so the next generated id would be ab2013_3.
    expect((await ingest(engine, "adult_a", "t_a")).ok).toBe(true);

    const explicit = engine.generateCaAb2013Manifest({
      manifestId: "ab2013_3",
      datasetName: "first",
      intendedPurpose: "p1",
    });
    expect(explicit.ok).toBe(true);

    const auto = engine.generateCaAb2013Manifest({ datasetName: "second-auto", intendedPurpose: "p2" });
    expect(auto.ok).toBe(true);
    if (!auto.ok) return;
    expect(auto.manifest.manifestId).not.toBe("ab2013_3");
    expect(engine.listManifests().map((m) => `${m.manifestId}:${m.datasetName}`).sort()).toEqual([
      "ab2013_3:first",
      `${auto.manifest.manifestId}:second-auto`,
    ]);

    const duplicate = engine.generateCaAb2013Manifest({
      manifestId: "ab2013_3",
      datasetName: "third-explicit-dup",
      intendedPurpose: "p3",
    });
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) expect(duplicate.code).toBe("DUPLICATE_MANIFEST_ID");
    expect(engine.listManifests()).toHaveLength(2);
  });

  it("a generated checkpoint id does not overwrite an explicit checkpoint", async () => {
    const engine = new ModelFlywheelEngine({ clock: new SimClock(START_MS), rng: new Rng("fw-auto-ckpt") });
    expect((await ingest(engine, "adult_a", "t_a")).ok).toBe(true);
    // Ingest + manifest consume seq 1-3, so the next generated id would be fw_ckpt_4.
    const manifest = engine.generateCaAb2013Manifest({ datasetName: "ds", intendedPurpose: "p" });
    expect(manifest.ok).toBe(true);
    if (!manifest.ok) return;

    const sha = createHash("sha256").update("ckpt").digest("hex");
    const base = {
      baseLicense: "Apache-2.0",
      artifactFormat: "safetensors",
      sha256Digest: sha,
      sigstoreBundle: {
        rekorLogId: "rekor-2026-11-20-entry-9918273645",
        certificateIssuer: "https://token.actions.githubusercontent.com",
        signature: "sigstore_cosign_verified_bundle_signature_v1",
        subjectDigestSha256: sha,
      },
      ab2013Manifest: manifest.manifest,
    };

    const explicit = engine.registerModelCheckpoint({ ...base, checkpointId: "fw_ckpt_4", modelName: "first-explicit" });
    expect(explicit.ok).toBe(true);

    const auto = engine.registerModelCheckpoint({ ...base, modelName: "second-auto" });
    expect(auto.ok).toBe(true);
    if (!auto.ok) return;
    expect(auto.checkpoint.checkpointId).not.toBe("fw_ckpt_4");
    expect(engine.listCheckpoints().map((c) => `${c.checkpointId}:${c.modelName}`).sort()).toEqual([
      "fw_ckpt_4:first-explicit",
      `${auto.checkpoint.checkpointId}:second-auto`,
    ]);
  });
});
