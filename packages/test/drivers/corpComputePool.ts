import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Driver, Options } from "../../gen/corpComputePool.conformance.ts";
import type { ComputeBatch, Event } from "../../gen/corpComputePool.ts";

const START_MS = Date.UTC(2026, 10, 1, 14, 0, 0);

const INITIAL_BATCH: ComputeBatch = {
  phase: "BatchIdle",
  tier: "WebGPU",
  hasMemberPii: false,
  hasMinorData: false,
  proofVerified: false,
  rewardCents: 0,
  paidCents: 0,
};

interface EngineSlot {
  engine: any;
  batchId?: string;
}

let runtimePromise: Promise<{ SimClock: any; Rng: any; ComputePoolEngine: any }> | undefined;
async function loadRuntime() {
  if (!runtimePromise) {
    const repo = process.env.THENETWORK_VIBESTACK_REPO;
    if (!repo) throw new Error("Run corpComputePool driver through packages/scripts/vibestack.ts");
    runtimePromise = Promise.all([
      import(pathToFileURL(join(repo, "packages/core/src/clock.ts")).href),
      import(pathToFileURL(join(repo, "packages/core/src/rng.ts")).href),
      import(pathToFileURL(join(repo, "packages/corporation/src/compute-pool.ts")).href),
    ]).then(([clockMod, rngMod, cmpMod]) => ({
      SimClock: clockMod.SimClock,
      Rng: rngMod.Rng,
      ComputePoolEngine: cmpMod.ComputePoolEngine,
    }));
  }
  return runtimePromise;
}

const slots = new Map<string, EngineSlot>();
let seq = 0;

async function slotFor(key: string): Promise<EngineSlot> {
  let slot = slots.get(key);
  if (!slot) {
    const { SimClock, Rng, ComputePoolEngine } = await loadRuntime();
    slot = {
      engine: new ComputePoolEngine({
        clock: new SimClock(START_MS),
        rng: new Rng(`corp-compute-${key}`),
      }),
    };
    slots.set(key, slot);
  }
  return slot;
}

export const driver: Driver = {
  async reset() {
    slots.clear();
    seq = 0;
  },

  async dispatch(key: string, event: Event) {
    const slot = await slotFor(key);
    const { engine } = slot;

    switch (event.type) {
      case "assignWorkBatch": {
        if (slot.batchId) return "refused";
        const batchId = `bat_${++seq}`;
        const res = engine.assignBatch({
          batchId,
          contributorId: `contrib_${seq}`,
          contributorAge: event.contributorAge,
          tier: event.tier,
          hasMemberPii: event.hasMemberPii,
          hasMinorData: event.hasMinorData,
          rewardCents: event.rewardCents,
        });
        if (!res.ok) return "refused";
        slot.batchId = res.batch.batchId;
        return "accepted";
      }

      case "verifyWorkBatch": {
        if (!slot.batchId) return "refused";
        const current = engine.getBatch(slot.batchId);
        if (!current || current.state.phase !== "BatchAssigned") return "refused";
        // In corpComputePool.md, invalid proof/spot-check is refused without mutating BatchAssigned;
        // explicit batch rejection is modeled by the separate `rejectWorkBatch` event.
        if (!event.proofMatches || !event.deterministicCheckPassed) return "refused";
        const res = engine.verifyBatch(slot.batchId, {
          toplocHash: current.expectedToplocHash,
          deterministicCheckPassed: true,
        });
        return res.ok ? "accepted" : "refused";
      }

      case "rejectWorkBatch": {
        if (!slot.batchId) return "refused";
        const current = engine.getBatch(slot.batchId);
        if (!current || current.state.phase !== "BatchAssigned") return "refused";
        engine.verifyBatch(slot.batchId, {
          toplocHash: "0".repeat(48),
          deterministicCheckPassed: false,
        });
        const after = engine.getBatch(slot.batchId);
        return after?.state.phase === "BatchRejected" ? "accepted" : "refused";
      }

      case "payWorkBatch": {
        if (!slot.batchId) return "refused";
        const res = engine.payBatch(slot.batchId);
        return res.ok ? "accepted" : "refused";
      }
    }
  },

  async observe(key: string): Promise<ComputeBatch> {
    const slot = await slotFor(key);
    if (!slot.batchId) return { ...INITIAL_BATCH };
    return slot.engine.getBatch(slot.batchId).state;
  },
};

export const options: Options = { keys: ["batch-a", "batch-b"], walks: 24, steps: 8 };
