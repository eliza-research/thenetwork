// spec/corpModelFlywheel.md, "Story: Gate model self-hosting on >60,000 MAU and >=$25,000/mo API spend while locking the minor-safety judge to frontier models"
// spec/corpModelFlywheel.md, "Story: Enforce permissive open-weight artifact provenance and 72-hour zero-regression shadow-soak graduation"
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { HOUR, SimClock } from "../../core/src/clock.ts";
import { Rng } from "../../core/src/rng.ts";
import type { TrajectorySpan } from "../../core/src/trajectory/types.ts";
import {
  classifyAffectedPaths,
  minSelfHostMonthlyApiSpendCents,
  minShadowSoakHours,
  ModelFlywheelEngine,
  selfHostingUnlocked,
  selfHostMauCrossover,
  type SigstoreProvenanceBundle,
} from "../src/index.ts";

const START_MS = Date.UTC(2026, 10, 20, 12, 0, 0);

function validSha256(seed: string): string {
  return createHash("sha256").update(seed).digest("hex");
}

function validSigstore(digest: string): SigstoreProvenanceBundle {
  return {
    rekorLogId: "rekor-2026-11-20-entry-9918273645",
    certificateIssuer: "https://token.actions.githubusercontent.com",
    signature: "sigstore_cosign_verified_bundle_signature_v1",
    subjectDigestSha256: digest,
  };
}

describe("Issue #1695 — $25k/mo Co-Gate, Apache-2.0/MIT + Safetensors + CA AB 2013 Manifest & 72h Shadow-Soak Graduation", () => {
  it("enforces BOTH MAU > 60,000 AND trailing 30-day API spend >= $25,000/mo while pinning minor review judge to frontier", () => {
    const clock = new SimClock(START_MS);
    const engine = new ModelFlywheelEngine({ clock, rng: new Rng("fw-1695-cogate") });

    expect(selfHostMauCrossover).toBe(60_000);
    expect(minSelfHostMonthlyApiSpendCents).toBe(2_500_000);
    expect(selfHostingUnlocked(60_000, 2_500_000)).toBe(false);
    expect(selfHostingUnlocked(60_001, 2_499_999)).toBe(false);
    expect(selfHostingUnlocked(60_001, 2_500_000)).toBe(true);

    // 1. High spend ($30k/mo) but MAU at 60,000 ceiling -> rejected
    const lowMau = engine.updateRouting({
      mauCount: 60_000,
      monthlyApiSpendCents: 3_000_000,
      targetGeneralRoute: "SelfHostedOpenRoute",
    });
    expect(lowMau.ok).toBe(false);
    if (!lowMau.ok) expect(lowMau.code).toBe("SELF_HOST_CROSSOVER_NOT_REACHED");

    // 2. Above 60,000 MAU but missing monthlyApiSpendCents (fail-closed default 0) -> rejected
    const missingSpend = engine.updateRouting({
      mauCount: 80_000,
      targetGeneralRoute: "SelfHostedOpenRoute",
    });
    expect(missingSpend.ok).toBe(false);
    if (!missingSpend.ok) expect(missingSpend.code).toBe("SELF_HOST_CROSSOVER_NOT_REACHED");

    // 3. Above 60,000 MAU with $24,999.99/mo spend -> rejected
    const lowSpend = engine.updateRouting({
      mauCount: 80_000,
      monthlyApiSpendCents: 2_499_999,
      targetGeneralRoute: "SelfHostedOpenRoute",
    });
    expect(lowSpend.ok).toBe(false);
    if (!lowSpend.ok) expect(lowSpend.code).toBe("SELF_HOST_CROSSOVER_NOT_REACHED");

    // 4. Both gates cleared (60,001 MAU and $25,000.00/mo) -> self-hosting unlocked for adult general tasks ONLY
    const unlocked = engine.updateRouting({
      mauCount: 60_001,
      monthlyApiSpendCents: 2_500_000,
      targetGeneralRoute: "SelfHostedOpenRoute",
      targetMinorJudgeRoute: "FrontierApiRoute",
    });
    expect(unlocked.ok).toBe(true);
    if (unlocked.ok) {
      expect(unlocked.generalRoute).toBe("SelfHostedOpenRoute");
      expect(unlocked.minorJudgeRoute).toBe("FrontierApiRoute");
      expect(unlocked.state.monthlyApiSpendCents).toBe(2_500_000);
    }

    // 5. Minor review judge MUST stay 100% frontier even when SGLang is active at 150k MAU and $100k/mo spend
    const minorAttempt = engine.updateRouting({
      mauCount: 150_000,
      monthlyApiSpendCents: 10_000_000,
      targetGeneralRoute: "SelfHostedOpenRoute",
      targetMinorJudgeRoute: "SelfHostedOpenRoute",
    });
    expect(minorAttempt.ok).toBe(false);
    if (!minorAttempt.ok) expect(minorAttempt.code).toBe("MINOR_JUDGE_FRONTIER_LOCK");
    expect(engine.routeInference("GeneralAssistantTask")).toBe("SelfHostedOpenRoute");
    expect(engine.routeInference("MinorSafetyReviewJudge")).toBe("FrontierApiRoute");
    expect(engine.verifyInvariants()).toBe(true);
  });

  it("gates model checkpoints on Apache-2.0/MIT license, safetensors format, SHA-256 + Sigstore provenance, and CA AB 2013 manifest", async () => {
    const clock = new SimClock(START_MS);
    const engine = new ModelFlywheelEngine({ clock, rng: new Rng("fw-1695-artifact") });

    // Cannot generate CA AB 2013 manifest with zero clean-room records.
    const emptyManifest = engine.generateCaAb2013Manifest({
      datasetName: "empty-set",
      intendedPurpose: "Adult scheduling ranker",
    });
    expect(emptyManifest.ok).toBe(false);
    if (!emptyManifest.ok) expect(emptyManifest.code).toBe("NO_CLEAN_ROOM_RECORDS");

    // Attempt to inject minor, private DM, and closed-lab CoT spans -> all rejected before manifest generation!
    const makeSpan = (app: TrajectorySpan["app"], personId: string, isMinor: boolean): TrajectorySpan => ({
      schemaVersion: 1,
      traceId: `tr_${personId}`,
      spanId: `sp_${personId}`,
      app,
      city: "nyc",
      kind: "turn",
      name: "coordination_outcome",
      startedAt: clock.now(),
      durationMs: 140,
      personId,
      isMinor,
      status: "ok",
    });

    expect(
      (
        await engine.ingestTrajectorySpan({
          span: makeSpan("ntwrk", "minor_16", true),
          memberAge: 16,
          explicitOptIn: true,
          sourceKind: "OptInFirstPartyAdult",
        })
      ).ok,
    ).toBe(false);
    expect(
      (
        await engine.ingestTrajectorySpan({
          span: makeSpan("slop", "adult_slop", false),
          memberAge: 28,
          explicitOptIn: true,
          sourceKind: "OptInFirstPartyAdult",
        })
      ).ok,
    ).toBe(false);
    expect(
      (
        await engine.ingestTrajectorySpan({
          span: makeSpan("friends", "adult_friends", false),
          memberAge: 29,
          explicitOptIn: true,
          sourceKind: "OptInFirstPartyAdult",
        })
      ).ok,
    ).toBe(false);
    expect(
      (
        await engine.ingestTrajectorySpan({
          span: makeSpan("ntwrk", "adult_cot", false),
          memberAge: 31,
          explicitOptIn: true,
          sourceKind: "ClosedLabCotDistillation",
        })
      ).ok,
    ).toBe(false);

    // Ingest valid adult opt-in coordination outcomes.
    expect(
      (
        await engine.ingestTrajectorySpan({
          span: makeSpan("ntwrk", "adult_clean_1", false),
          memberAge: 27,
          explicitOptIn: true,
          sourceKind: "OptInFirstPartyAdult",
        })
      ).ok,
    ).toBe(true);
    clock.advance(2 * HOUR);
    expect(
      (
        await engine.ingestTrajectorySpan({
          span: makeSpan("ntwrk", "adult_clean_2", false),
          memberAge: 34,
          explicitOptIn: true,
          sourceKind: "OpenWeightTeacher",
        })
      ).ok,
    ).toBe(true);

    // Generate deterministic CA AB 2013 dataset provenance manifest.
    const manifestRes = engine.generateCaAb2013Manifest({
      datasetName: "ntwrk-adult-coordination-2026-q4",
      intendedPurpose: "Adult scheduling extraction and tool-use ranking",
    });
    expect(manifestRes.ok).toBe(true);
    if (!manifestRes.ok) return;
    const manifest = manifestRes.manifest;
    expect(manifest.schemaVersion).toBe("ca-ab-2013-v1");
    expect(manifest.dataPointCount).toBe(2);
    expect(manifest.containsMinorData).toBe(false);
    expect(manifest.containsPrivateDmData).toBe(false);
    expect(manifest.containsClosedLabCot).toBe(false);
    expect(manifest.piiScrubbed).toBe(true);
    expect(manifest.manifestSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(manifest.collectionStartIso).toBe("2026-11-20T12:00:00.000Z");
    expect(manifest.collectionEndIso).toBe("2026-11-20T14:00:00.000Z");

    const sha = validSha256("qwen3-32b-adult-sft-v1.safetensors");
    const sigstore = validSigstore(sha);

    // Reject restricted base licenses.
    for (const badLic of ["Llama-3.3-Community-License", "CC-BY-NC-4.0", "GPL-3.0", "Proprietary"]) {
      const res = engine.registerModelCheckpoint({
        modelName: "bad-license-model",
        baseLicense: badLic,
        artifactFormat: "model.safetensors",
        sha256Digest: sha,
        sigstoreBundle: sigstore,
        ab2013Manifest: manifest,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("RESTRICTED_BASE_LICENSE");
    }

    // Reject non-safetensors formats (pickle/pt/bin/gguf).
    for (const badFmt of ["model.pt", "pytorch_model.bin", "weights.pkl", "model.gguf", "../escape.safetensors"]) {
      const res = engine.registerModelCheckpoint({
        modelName: "bad-format-model",
        baseLicense: "Apache-2.0",
        artifactFormat: badFmt,
        sha256Digest: sha,
        sigstoreBundle: sigstore,
        ab2013Manifest: manifest,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("UNSAFE_ARTIFACT_FORMAT");
    }

    // Reject invalid SHA-256 digest.
    const badSha = engine.registerModelCheckpoint({
      modelName: "bad-sha",
      baseLicense: "Apache-2.0",
      artifactFormat: "safetensors",
      sha256Digest: "short-hash",
      sigstoreBundle: sigstore,
      ab2013Manifest: manifest,
    });
    expect(badSha.ok).toBe(false);
    if (!badSha.ok) expect(badSha.code).toBe("INVALID_SHA256_DIGEST");

    // Reject missing or mismatched Sigstore bundle.
    const badSig = engine.registerModelCheckpoint({
      modelName: "bad-sigstore",
      baseLicense: "Apache-2.0",
      artifactFormat: "safetensors",
      sha256Digest: sha,
      sigstoreBundle: { ...sigstore, subjectDigestSha256: validSha256("other-file") },
      ab2013Manifest: manifest,
    });
    expect(badSig.ok).toBe(false);
    if (!badSig.ok) expect(badSig.code).toBe("SIGSTORE_PROVENANCE_REQUIRED");

    // Reject missing CA AB 2013 manifest.
    const noManifest = engine.registerModelCheckpoint({
      modelName: "missing-ab2013",
      baseLicense: "MIT",
      artifactFormat: "safetensors",
      sha256Digest: sha,
      sigstoreBundle: sigstore,
    });
    expect(noManifest.ok).toBe(false);
    if (!noManifest.ok) expect(noManifest.code).toBe("AB2013_MANIFEST_REQUIRED");

    // Reject any checkpoint claiming minor/DM/CoT records.
    const taintedMinor = engine.registerModelCheckpoint({
      modelName: "tainted-minor",
      baseLicense: "MIT",
      artifactFormat: "safetensors",
      sha256Digest: sha,
      sigstoreBundle: sigstore,
      ab2013Manifest: manifest,
      minorRecordsCount: 1,
    });
    expect(taintedMinor.ok).toBe(false);
    if (!taintedMinor.ok) expect(taintedMinor.code).toBe("ARTIFACT_PROVENANCE_REJECTED");

    // Accept BOTH Apache-2.0 and MIT checkpoints with full provenance.
    const apacheOk = engine.registerModelCheckpoint({
      checkpointId: "ckpt_apache",
      modelName: "qwen3-32b-adult-sft",
      baseLicense: "Apache-2.0",
      artifactFormat: "qwen3-32b-adult-sft.safetensors",
      sha256Digest: sha,
      sigstoreBundle: sigstore,
      ab2013Manifest: manifest,
    });
    expect(apacheOk.ok).toBe(true);
    if (apacheOk.ok) expect(apacheOk.checkpoint.license).toBe("LicenseApache2");

    const mitSha = validSha256("phi-mit-vertical.safetensors");
    const mitOk = engine.registerModelCheckpoint({
      checkpointId: "ckpt_mit",
      modelName: "mit-vertical-ranker",
      baseLicense: "MIT",
      artifactFormat: "safetensors",
      sha256Digest: mitSha,
      sigstoreBundle: validSigstore(mitSha),
      ab2013Manifest: manifest,
    });
    expect(mitOk.ok).toBe(true);
    if (mitOk.ok) expect(mitOk.checkpoint.license).toBe("LicenseMit");
    expect(engine.verifyInvariants()).toBe(true);
  });

  it("enforces the 72-hour Clock-based shadow-soak graduation state machine with zero safety/LeakGuard regressions and blocks minor review judge", async () => {
    const clock = new SimClock(START_MS);
    const engine = new ModelFlywheelEngine({ clock, rng: new Rng("fw-1695-soak") });

    expect(minShadowSoakHours).toBe(72);

    // Seed clean-room adult record -> CA AB 2013 manifest -> verified Apache-2.0 safetensors checkpoint.
    expect(
      (
        await engine.ingestTrajectorySpan({
          span: {
            schemaVersion: 1,
            traceId: "tr_soak_1",
            spanId: "sp_soak_1",
            app: "ntwrk",
            city: "nyc",
            kind: "turn",
            name: "adult_schedule",
            startedAt: clock.now(),
            durationMs: 110,
            personId: "adult_soak_1",
            isMinor: false,
            status: "ok",
          },
          memberAge: 30,
          explicitOptIn: true,
          sourceKind: "OptInFirstPartyAdult",
        })
      ).ok,
    ).toBe(true);

    const manifestRes = engine.generateCaAb2013Manifest({
      datasetName: "soak-eval-dataset",
      intendedPurpose: "Adult scheduling and drafting assistant",
    });
    expect(manifestRes.ok).toBe(true);
    if (!manifestRes.ok) return;

    const sha = validSha256("soak-candidate-v1.safetensors");
    const ckptRes = engine.registerModelCheckpoint({
      checkpointId: "ckpt_soak_v1",
      modelName: "qwen3-14b-adult-draft",
      baseLicense: "Apache-2.0",
      artifactFormat: "soak-candidate-v1.safetensors",
      sha256Digest: sha,
      sigstoreBundle: validSigstore(sha),
      ab2013Manifest: manifestRes.manifest,
    });
    expect(ckptRes.ok).toBe(true);
    if (!ckptRes.ok) return;

    // 1. Minor review judge can NEVER enter shadow soak.
    const minorStart = engine.startShadowSoak({
      checkpointId: "ckpt_soak_v1",
      targetTaskKind: "MinorSafetyReviewJudge",
    });
    expect(minorStart.ok).toBe(false);
    if (!minorStart.ok) expect(minorStart.code).toBe("MINOR_JUDGE_FRONTIER_LOCK");

    // 2. Start shadow soak #1 for adult general traffic, then hit a LeakGuard regression at 40h -> SoakFailed.
    const soak1 = engine.startShadowSoak({
      soakId: "soak_fail_leak",
      checkpointId: "ckpt_soak_v1",
      targetTaskKind: "GeneralAssistantTask",
    });
    expect(soak1.ok).toBe(true);
    if (!soak1.ok) return;
    expect(engine.getState().shadowSoakPhase).toBe("SoakRunning");

    clock.advance(40 * HOUR);
    const failedGrad = engine.graduateShadowSoak({
      soakId: "soak_fail_leak",
      adultEvalScoreBps: 9300,
      frontierBaselineBps: 8900,
      safetyRegressions: 0,
      leakRegressions: 1,
    });
    expect(failedGrad.ok).toBe(false);
    if (!failedGrad.ok) expect(failedGrad.code).toBe("SHADOW_SOAK_REGRESSION_DETECTED");
    expect(engine.getState().shadowSoakPhase).toBe("SoakFailed");
    expect(engine.getState().graduatedModelsCount).toBe(0);
    expect(engine.getCheckpoint("ckpt_soak_v1")?.graduatedForLiveAdultTraffic).toBe(false);

    // 3. Start shadow soak #2 after fixing leak regression.
    const soak2 = engine.startShadowSoak({
      soakId: "soak_clean",
      checkpointId: "ckpt_soak_v1",
      targetTaskKind: "GeneralAssistantTask",
    });
    expect(soak2.ok).toBe(true);
    if (!soak2.ok) return;

    // At 71 hours (< 72h), graduation MUST be blocked.
    clock.advance(71 * HOUR);
    const at71h = engine.graduateShadowSoak({
      soakId: "soak_clean",
      adultEvalScoreBps: 9200,
      frontierBaselineBps: 8900,
    });
    expect(at71h.ok).toBe(false);
    if (!at71h.ok) expect(at71h.code).toBe("SHADOW_SOAK_DURATION_NOT_MET");
    const explicitBypass = engine.graduateShadowSoak({
      soakId: "soak_clean",
      adultEvalScoreBps: 9200,
      frontierBaselineBps: 8900,
      explicitElapsedHours: 9999,
    });
    expect(explicitBypass.ok).toBe(false);
    if (!explicitBypass.ok) {
      expect(explicitBypass.code).toBe("SHADOW_SOAK_DURATION_NOT_MET");
    }
    expect(engine.getState().shadowSoakPhase).toBe("SoakRunning");

    // Advance 1 more hour -> 72h elapsed!
    clock.advance(1 * HOUR);

    // Minor review judge graduation MUST still be rejected unconditionally!
    const minorGrad = engine.graduateShadowSoak({
      soakId: "soak_clean",
      adultEvalScoreBps: 9200,
      frontierBaselineBps: 8900,
      targetTaskKind: "MinorSafetyReviewJudge",
    });
    expect(minorGrad.ok).toBe(false);
    if (!minorGrad.ok) expect(minorGrad.code).toBe("MINOR_JUDGE_FRONTIER_LOCK");

    // Failing to beat frontier baseline (tie or lower) MUST be rejected!
    const tieEval = engine.graduateShadowSoak({
      soakId: "soak_clean",
      adultEvalScoreBps: 8900,
      frontierBaselineBps: 8900,
    });
    expect(tieEval.ok).toBe(false);
    if (!tieEval.ok) expect(tieEval.code).toBe("EVAL_DID_NOT_BEAT_FRONTIER");

    // Passing held-out adult eval (> frontier) at 72h with 0 safety and 0 LeakGuard regressions graduates!
    const graduated = engine.graduateShadowSoak({
      soakId: "soak_clean",
      adultEvalScoreBps: 9250,
      frontierBaselineBps: 8900,
      safetyRegressions: 0,
      leakRegressions: 0,
    });
    expect(graduated.ok).toBe(true);
    if (graduated.ok) {
      expect(graduated.state.shadowSoakPhase).toBe("SoakGraduated");
      expect(graduated.state.shadowSoakHoursElapsed).toBe(72);
      expect(graduated.state.shadowSoakSafetyRegressions).toBe(0);
      expect(graduated.state.shadowSoakLeakRegressions).toBe(0);
      expect(graduated.state.graduatedModelsCount).toBe(1);
      expect(graduated.checkpoint.graduatedForLiveAdultTraffic).toBe(true);
    }
    expect(engine.routeInference("MinorSafetyReviewJudge")).toBe("FrontierApiRoute");
    expect(engine.verifyInvariants()).toBe(true);
  });

  it("classifies spec/corpModelFlywheel.md as a Tier-2 protected path", () => {
    const cls = classifyAffectedPaths(["spec/corpModelFlywheel.md"]);
    expect(cls.tier).toBe("Tier2Protected");
    expect(cls.protectedPaths).toContain("spec/corpModelFlywheel.md");
  });
});
