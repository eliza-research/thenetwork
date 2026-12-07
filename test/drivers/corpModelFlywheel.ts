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
}

let runtimePromise: Promise<{ SimClock: any; Rng: any; AgeAuthority: any; ModelFlywheelEngine: any }> | undefined;
async function loadRuntime() {
  if (!runtimePromise) {
    const repo = process.env.THENETWORK_VIBESTACK_REPO;
    if (!repo) throw new Error("Run corpModelFlywheel driver through scripts/vibestack.ts");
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
          targetGeneralRoute: event.targetGeneralRoute,
          targetMinorJudgeRoute: event.targetMinorJudgeRoute,
        });
        return res.ok ? "accepted" : "refused";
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
