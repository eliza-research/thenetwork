import { expect, test } from "vitest";
import { isDeepStrictEqual } from "node:util";
import { BASELINES } from "../src/apps/love/baselines.ts";
import { loveEngineMatcher } from "../src/apps/love/enginePack.ts";
import { loveMetrics } from "../src/apps/love/metrics.ts";
import { isSafe, LoveOracle } from "../src/apps/love/oracle.ts";
import { extraOf, worldOptions, type Extra } from "../src/apps/love/packEval.ts";
import { generateLovePersonas, groupOf } from "../src/apps/love/persona.ts";
import { runLoveWorld, runLoveWorldAsync } from "../src/apps/love/world.ts";

test("Love's initial feasible cohort stays fixed when real widening answers change profiles", async () => {
  const rows = [];
  for (const seed of [1, 2, 9]) {
    const settings = { seed, perCity: 70, weeks: 4 };
    const initial = generateLovePersonas(settings), real = initial.filter(isSafe);
    const oracle = new LoveOracle(initial, seed);
    // Establish membership before any engine or persona action.
    const eligible = real.filter(p => real.some(q => oracle.statedMutual(p, q, 0)));
    for (const arm of ["widen", "no-widen", "random"] as const) {
      const opts = { ...settings, personas: structuredClone(initial) };
      const r = arm === "random"
        ? runLoveWorld({ ...opts, matcher: BASELINES.random })
        : await runLoveWorldAsync({ ...opts, matcher: loveEngineMatcher({ seed }), ...worldOptions({ widen: arm === "widen" }) });
      const expected: Extra["feasibleGroups"] = {};
      for (const p of eligible) {
        const g = expected[groupOf(p)] ??= { dates: 0, memberMonths: 0 };
        g.memberMonths += settings.weeks / 4.345;
        g.dates += r.flows.filter(f => f.stage === "date" && (f.first === p.id || f.partner === p.id)).length;
      }
      const actual = extraOf(r, loveMetrics(r)).feasibleGroups;
      rows.push({ seed, arm, widened: r.asks?.widened ?? 0, initialMembers: eligible.length,
        reportedMembers: Math.round(Object.values(actual).reduce((n, g) => n + g.memberMonths, 0) / (settings.weeks / 4.345)),
        initialDates: Object.values(expected).reduce((n, g) => n + g.dates, 0),
        reportedDates: Object.values(actual).reduce((n, g) => n + g.dates, 0),
        groupsMatch: isDeepStrictEqual(actual, expected) });
    }
  }
  // Run all nine worlds before asserting; widening and both controls are observed on the base.
  console.table(rows);
  for (const row of rows) {
    expect(row.initialMembers).toBeGreaterThan(0);
    if (row.arm === "widen") expect(row.widened).toBeGreaterThan(0);
    else expect(row.widened).toBe(0);
  }
  expect(rows.map(({ seed, arm, groupsMatch }) => ({ seed, arm, groupsMatch })))
    .toEqual([1, 2, 9].flatMap(seed => (["widen", "no-widen", "random"] as const).map(arm => ({ seed, arm, groupsMatch: true }))));
}, 120_000);
