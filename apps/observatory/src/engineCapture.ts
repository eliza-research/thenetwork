import type { City, Engine, WorldSnapshot } from "@thenetwork/core";
import { runEngine } from "@thenetwork/engine";
import { summarizeRun } from "@thenetwork/network/service/run-summary";
import type { EngineRunSummary } from "./types.ts";

export { summarizeRun, storedRunSummary, type StoredRunSummary } from "@thenetwork/network/service/run-summary";

export async function runEngineSummarized(snapshot: WorldSnapshot, opts: { seed: number; city?: City; shadow?: boolean }) {
  const t0 = performance.now();
  const { proposals, runLog } = await runEngine(snapshot, opts.city ? { seed: opts.seed, cities: [opts.city] } : { seed: opts.seed });
  const mine = opts.city ? proposals.filter(p => p.city === opts.city) : proposals;
  const summary = summarizeRun(runLog, mine, { at: snapshot.now, city: opts.city, wallMs: Math.round(performance.now() - t0), shadow: opts.shadow });
  return { proposals: mine, runLog, summary };
}

/** A numeric seed the engine can replay: a non-finite seed (NaN/Infinity) reads as the default, like no seed. */
export const finiteCaptureSeed = (seed: number | string | undefined): number =>
  typeof seed === "number" && Number.isFinite(seed) ? seed : 1;

export class CapturingEngine implements Engine {
  readonly name = "engine-v1";
  readonly runOf = new Map<string, string>();
  constructor(private onRun: (s: EngineRunSummary) => void, private onStart?: (city?: City) => void) {}
  async propose(snapshot: WorldSnapshot, opts?: { city?: City; seed?: number | string }) {
    this.onStart?.(opts?.city);
    const seed = finiteCaptureSeed(opts?.seed);
    const { proposals, summary } = await runEngineSummarized(snapshot, { seed, city: opts?.city });
    for (const p of proposals) this.runOf.set(p.id, summary.id);
    this.onRun(summary);
    return proposals;
  }
}
