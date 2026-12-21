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

export class CapturingEngine implements Engine {
  readonly name = "engine-v1";
  readonly runOf = new Map<string, string>();
  constructor(private onRun: (s: EngineRunSummary) => void, private onStart?: (city?: City) => void) {}
  async propose(snapshot: WorldSnapshot, opts?: { city?: City; seed?: number | string }) {
    this.onStart?.(opts?.city);
    const seed = typeof opts?.seed === "number" ? opts.seed : 1;
    const { proposals, summary } = await runEngineSummarized(snapshot, { seed, city: opts?.city });
    this.runOf.clear();
    for (const p of proposals) this.runOf.set(p.id, summary.id);
    this.onRun(summary);
    return proposals;
  }
}
