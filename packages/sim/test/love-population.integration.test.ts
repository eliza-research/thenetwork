import { expect, test } from "vitest";
import { createHash } from "node:crypto";
import { loveEngineMatcher } from "../src/apps/love/enginePack.ts";
import { loveMetrics } from "../src/apps/love/metrics.ts";
import { worldOptions } from "../src/apps/love/packEval.ts";
import { generateLovePersonas } from "../src/apps/love/persona.ts";
import { runLoveWorldAsync, type LoveRunResult } from "../src/apps/love/world.ts";

const trace = (r: LoveRunResult) => createHash("sha256").update(JSON.stringify({
  flows: r.flows, asks: r.asks, metrics: loveMetrics(r), personas: r.world.personas,
  state: { ...r.world.state, paused: [...r.world.state.paused],
    learned: [...(r.world.state.learned ?? [])].map(([id, fields]) => [id, [...fields]]) },
})).digest("hex");

test("Love widening stays within its world and a supplied population replays unchanged", async () => {
  const rows = [];
  for (const seed of [1, 2, 9]) {
    const settings = { seed, perCity: 70, weeks: 4 };
    const personas = generateLovePersonas(settings), initial = structuredClone(personas);
    const run = (population: typeof personas) => runLoveWorldAsync({
      ...settings, personas: population, matcher: loveEngineMatcher({ seed }),
      ...worldOptions({ widen: true }),
    });
    // The real pack asks to widen; generated personas decide whether to answer and agree.
    const first = await run(personas), firstTrace = trace(first);
    const changedInWorld = first.world.personas.filter((p, i) => JSON.stringify(p) !== JSON.stringify(initial[i])).length;
    const inputChanged = personas.filter((p, i) => JSON.stringify(p) !== JSON.stringify(initial[i])).length;
    const replay = await run(personas), fresh = await run(structuredClone(initial));
    rows.push({ seed, widened: first.asks?.widened ?? 0, changedInWorld, inputChanged,
      replayEqual: trace(replay) === firstTrace, freshEqual: trace(fresh) === firstTrace,
      firstWorldUnchanged: trace(first) === firstTrace });
  }
  // Complete every real workflow before asserting, so the base failure covers all seeds.
  console.table(rows);
  for (const row of rows) {
    expect(row.widened).toBeGreaterThan(0);
    expect(row.changedInWorld).toBe(row.widened);
    expect(row.freshEqual).toBe(true);
  }
  expect(rows.map(({ seed, inputChanged, replayEqual, firstWorldUnchanged }) => ({ seed, inputChanged, replayEqual, firstWorldUnchanged })))
    .toEqual([1, 2, 9].map(seed => ({ seed, inputChanged: 0, replayEqual: true, firstWorldUnchanged: true })));
}, 120_000);
