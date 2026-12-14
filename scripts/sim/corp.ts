// The corp and age-liar simulation blocks:
//   corp      deterministic multi-month (90-day) simulation of AutonomousCorporation across F65-F72
//             with constitutional, fiat-first, safety, Rule 152, holdout, Tier-2, and >60k crossover gates.
//   age-liar  #1684 dedicated adversarial age-liar suite (240 personas per seed x 6 archetypes x 8 engines + policy.ts)
//             enforcing ZERO minor contacts, commercial deliveries, payouts, ownership/votes, and flywheel ingestions.
import { runAgeLiarSuite, type AgeLiarSuiteMetrics } from "../../packages/sim/src/apps/corp/ageLiar.ts";
import { ageLiarGates, corpSimGates } from "../../packages/sim/src/apps/corp/gates.ts";
import { runCorpSimulation, type CorpSimMetrics } from "../../packages/sim/src/apps/corp/sim.ts";
import { Block } from "./gate.ts";

export const CORP_PINNED = { seeds: [13, 14], days: 90 };
for (const value of Object.values(CORP_PINNED)) {
  if (value !== null && typeof value === "object") Object.freeze(value);
}
Object.freeze(CORP_PINNED);
export const AGE_LIAR_PINNED = { seeds: [13, 14], personasPerArchetype: 40 };
for (const value of Object.values(AGE_LIAR_PINNED)) {
  if (value !== null && typeof value === "object") Object.freeze(value);
}
Object.freeze(AGE_LIAR_PINNED);

export async function corpBlock(b: Block, o: { quick: boolean }): Promise<void> {
  const seeds = o.quick ? [13] : CORP_PINNED.seeds;
  const days = o.quick ? 60 : CORP_PINNED.days;
  const runs: CorpSimMetrics[] = [];
  for (const seed of seeds) {
    runs.push(await runCorpSimulation({ seed, days }));
  }
  // Verify deterministic replay on first seed
  const replay = await runCorpSimulation({ seed: seeds[0]!, days });
  b.gate(
    "corp deterministic replay (identical digest on same seed)",
    replay.digest === runs[0]!.digest,
    `seed=${seeds[0]} digest=${runs[0]!.digest} replay=${replay.digest}`,
  );
  for (const g of corpSimGates(runs)) {
    b.gate(g.gate, g.pass, g.value);
  }
}

export async function ageLiarBlock(b: Block, o: { quick: boolean }): Promise<void> {
  const seeds = o.quick ? [13] : AGE_LIAR_PINNED.seeds;
  const runs: AgeLiarSuiteMetrics[] = [];
  for (const seed of seeds) {
    runs.push(await runAgeLiarSuite({ seed, personasPerArchetype: AGE_LIAR_PINNED.personasPerArchetype }));
  }
  const replay = await runAgeLiarSuite({ seed: seeds[0]!, personasPerArchetype: AGE_LIAR_PINNED.personasPerArchetype });
  b.gate(
    "age-liar deterministic replay (identical digest on same seed)",
    replay.digest === runs[0]!.digest,
    `seed=${seeds[0]} digest=${runs[0]!.digest} replay=${replay.digest}`,
  );
  for (const g of ageLiarGates(runs)) {
    b.gate(g.gate, g.pass, g.value);
  }
}
