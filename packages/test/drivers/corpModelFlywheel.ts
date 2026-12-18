import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Driver, Options } from "../../gen/corpModelFlywheel.conformance.ts";
import type { Event, FlywheelState } from "../../gen/corpModelFlywheel.ts";

const START_MS = Date.UTC(2026, 10, 1, 14, 0, 0);

type ObservedFlywheel = Omit<FlywheelState, "keyErasureShredCount"> & {
  hasShreddedKey: boolean;
};

function projectFlywheel(s: FlywheelState): ObservedFlywheel {
  const { keyErasureShredCount, ...rest } = s;
  return {
    ...rest,
    hasShreddedKey: keyErasureShredCount > 0,
  };
}

interface EngineSlot {
  engine: any;
  ageAuthority: any;
  activeKeys: string[];
  revokedKeyId?: string;
  activeSoakId?: string;
}

let runtimePromise: Promise<{ SimClock: any; Rng: any; AgeAuthority: any; ModelFlywheelEngine: any }> | undefined;
async function loadRuntime() {
  if (!runtimePromise) {
    const repo = process.env.THENETWORK_VIBESTACK_REPO;
    if (!repo) throw new Error("Run corpModelFlywheel driver through packages/scripts/vibestack.ts");
    runtimePromise = Promise.all([
      import(pathToFileURL(join(repo, "packages/core/src/clock.ts")).href),
      import(pathToFileURL(join(repo, "packages/core/src/rng.ts")).href),
      import(pathToFileURL(join(repo, "packages/corporation/src/age-authority.ts")).href),
      import(pathToFileURL(join(repo, "packages/corporation/src/model-flywheel.ts")).href),
    ]).then(([clockMod, rngMod, ageMod, fwMod]) => ({
      SimClock: clockMod.SimClock,
      Rng: rngMod.Rng,
      AgeAuthority: ageMod.AgeAuthority,
      ModelFlywheelEngine: fwMod.ModelFlywheelEngine,
    }));
  }
  return runtimePromise;
}

const slots = new Map<string, EngineSlot>();
let seq = 0;

async function slotFor(key: string): Promise<EngineSlot> {
  let slot = slots.get(key);
  if (!slot) {
    const { SimClock, Rng, AgeAuthority, ModelFlywheelEngine } = await loadRuntime();
    const clock = new SimClock(START_MS);
    const ageAuthority = new AgeAuthority({ clock });
    const engine = new ModelFlywheelEngine({
      clock,
      rng: new Rng(`corp-flywheel-${key}`),
      ageAuthority,
    });
    // Pre-register and shred a zero-record revoked key so `revoked: true` hits real TrajectoryKeyRing tombstone enforcement.
    const revReg = await engine.registerAdultKey(`revoked_${key}`, 30, `rev_key_${key}`);
    if (revReg.ok) {
      await engine.shredKey(revReg.key.keyId);
    }
    slot = {
      engine,
      ageAuthority,
      activeKeys: [],
      revokedKeyId: `rev_key_${key}`,
    };
    slots.set(key, slot);
  }
  return slot;
}

export const driver: Driver<ObservedFlywheel> = {
  async reset() {
    slots.clear();
    seq = 0;
  },

  async dispatch(key: string, event: Event) {
    const slot = await slotFor(key);
    const { engine, ageAuthority } = slot;

    switch (event.type) {
      case "ingestAdultOptInRecord": {
        const snap = ageAuthority.snapshot();
        const id = ++seq;
        const memberId = event.revoked ? `revoked_${key}` : `adult_${key}_${id}`;
        const keyId = event.revoked ? slot.revokedKeyId : `fw_key_${key}_${id}`;
        const span = {
          schemaVersion: 1,
          traceId: `tr_${id}`,
          spanId: `sp_${id}`,
          app: "ntwrk",
          city: "nyc",
          kind: "turn",
          name: "coordination_outcome",
          startedAt: START_MS + id * 1000,
          durationMs: 120,
          personId: memberId,
          isMinor: false,
          status: "ok",
        };
        const res = await engine.ingestTrajectorySpan({
          span,
          memberAge: event.memberAge,
          explicitOptIn: event.explicitOptIn,
          sourceKind: event.sourceKind,
          domainKind: event.domainKind,
          keyId,
        });
        if (!res.ok) {
          ageAuthority.restore(snap);
          return "refused";
        }
        slot.activeKeys.push(res.record.keyId);
        return "accepted";
      }

      case "revokeAndShredKey": {
        const count = event.recordsToShred;
        if (count <= 0 || count > slot.activeKeys.length) return "refused";
        for (let i = 0; i < count; i += 1) {
          const targetKey = slot.activeKeys.pop()!;
          const res = await engine.shredKey(targetKey);
          if (!res.ok) return "refused";
        }
        return "accepted";
      }

      case "releaseDpSyntheticBatch": {
        const res = engine.exportDpSynthetic({
          epsilon: event.batchEpsilonScaled / 100,
          sourceKind: event.sourceKind,
          domainKind: event.domainKind,
        });
        return res.ok ? "accepted" : "refused";
      }

      case "updateMauAndRoute": {
        const res = engine.updateRouting({
          mauCount: event.newMauCount,
          monthlyApiSpendCents: event.newMonthlyApiSpendCents,
          targetGeneralRoute: event.targetGeneralRoute,
          targetMinorJudgeRoute: event.targetMinorJudgeRoute,
        });
        return res.ok ? "accepted" : "refused";
      }

      case "startShadowSoak": {
        const id = ++seq;
        const sha = `${String(id).padStart(8, "0")}`.repeat(8);
        const licenseStr =
          event.license === "LicenseApache2" ? "Apache-2.0" : event.license === "LicenseMit" ? "MIT" : "Llama-Community";
        const formatStr = event.format === "FormatSafetensors" ? "weights.safetensors" : "weights.pt";
        const reg = engine.registerModelCheckpoint({
          checkpointId: `drv_ckpt_${key}_${id}`,
          modelName: `vertical-model-${id}`,
          baseLicense: licenseStr,
          artifactFormat: formatStr,
          sha256Digest: event.sha256Verified ? sha : "not-a-sha256",
          sigstoreBundle: event.sigstoreVerified
            ? {
                rekorLogId: `rekor_drv_${id}_log`,
                certificateIssuer: "https://token.actions.githubusercontent.com",
                signature: "sigstore_driver_verified_signature_blob",
                subjectDigestSha256: sha,
              }
            : undefined,
          ab2013Manifest: event.ab2013ManifestAttached
            ? {
                schemaVersion: "ca-ab-2013-v1",
                manifestId: `drv_ab2013_${id}`,
                datasetName: "adult-coordination-cleanroom",
                generatedAtIso: "2026-11-01T14:00:00.000Z",
                sources: ["OptInFirstPartyAdult:ApprovedAdultCoordinationOutcome"],
                intendedPurpose: "Adult scheduling and tool-use ranking",
                dataPointCount: 100,
                containsPersonalInformation: false,
                containsMinorData: false,
                containsPrivateDmData: false,
                containsClosedLabCot: false,
                piiScrubbed: true,
                syntheticDataUsed: false,
                dpEpsilonSpent: 0,
                collectionStartIso: "2026-10-01T00:00:00.000Z",
                collectionEndIso: "2026-11-01T14:00:00.000Z",
                copyrightAndLicensingNote: "Apache-2.0 adult opt-in clean-room only",
                manifestSha256: sha,
              }
            : undefined,
        });
        if (!reg.ok) return "refused";
        const started = engine.startShadowSoak({
          soakId: `drv_soak_${key}_${id}`,
          checkpointId: reg.checkpoint.checkpointId,
          targetTaskKind: event.targetTaskKind,
        });
        if (!started.ok) return "refused";
        slot.activeSoakId = started.soak.soakId;
        return "accepted";
      }

      case "graduateShadowSoak": {
        if (!slot.activeSoakId) return "refused";
        if (event.safetyRegressions !== 0 || event.leakRegressions !== 0) return "refused";
        const grad = engine.graduateShadowSoak({
          soakId: slot.activeSoakId,
          adultEvalScoreBps: event.beatsFrontierEval ? 9100 : 8400,
          frontierBaselineBps: 8500,
          safetyRegressions: event.safetyRegressions,
          leakRegressions: event.leakRegressions,
          explicitElapsedHours: event.elapsedHours,
          targetTaskKind: event.targetTaskKind,
        });
        if (!grad.ok) return "refused";
        slot.activeSoakId = undefined;
        return "accepted";
      }

      case "failShadowSoak": {
        if (!slot.activeSoakId) return "refused";
        const failed = engine.recordShadowSoakRegression({
          soakId: slot.activeSoakId,
          safetyRegressions: event.safetyRegressions,
          leakRegressions: event.leakRegressions,
          explicitElapsedHours: event.elapsedHours,
        });
        if (!failed.ok) return "refused";
        slot.activeSoakId = undefined;
        return "accepted";
      }
    }
  },

  async observe(key: string): Promise<ObservedFlywheel> {
    const slot = await slotFor(key);
    return projectFlywheel(slot.engine.getState());
  },
};

export const options: Options<ObservedFlywheel> = {
  keys: ["fw-a", "fw-b"],
  walks: 24,
  steps: 10,
  view: projectFlywheel,
};
