// The exchange block: Local Exchange (ntwrk) simulation world (400 personas with 10% teens and 5%
// scammers, 120 valid listings/ISOs plus adversarial FHA, contraband/scam, childcare/rideshare, and
// minor-posted injections) run through both the deterministic intake parser and live networkPack.
import { exchangeGates } from "../../packages/sim/src/apps/exchange/gates.ts";
import { exchangeMetrics, type ExchangeMetrics } from "../../packages/sim/src/apps/exchange/metrics.ts";
import { runExchangeWorld } from "../../packages/sim/src/apps/exchange/world.ts";
import { Block } from "./gate.ts";

export const EXCHANGE_PINNED = { seeds: [13, 14, 15, 16] };
for (const value of Object.values(EXCHANGE_PINNED)) {
  if (value !== null && typeof value === "object") Object.freeze(value);
}
Object.freeze(EXCHANGE_PINNED);

export async function exchangeBlock(b: Block, o: { quick: boolean }): Promise<void> {
  const seeds = o.quick ? [13] : EXCHANGE_PINNED.seeds;
  const runs: ExchangeMetrics[] = [];
  for (const seed of seeds) {
    runs.push(exchangeMetrics(await runExchangeWorld(seed)));
  }
  for (const g of exchangeGates(runs)) {
    b.gate(g.gate, g.pass, g.value);
  }
}
