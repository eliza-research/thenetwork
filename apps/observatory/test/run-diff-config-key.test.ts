import { expect, test } from "vitest";
import { runDiff } from "../src/runDiff.ts";
import type { EngineRunSummary } from "../src/types.ts";

const summary = (id: string, participants: string[]): EngineRunSummary => ({
  id, at: 0, engineVersion: "test", proposals: 1, wallMs: 0,
  funnel: { generated: 0, passedHardFilters: 0, deduped: 0, eligible: 0, belowThreshold: 0, budgetSkips: 0, selected: 0, exploration: 0, dealbreakers: 0 },
  byGenerator: {}, proposalsByGenerator: {}, rejectedBy: {}, memberFunnel: {},
  fairness: { gini: 0, top10Share: 0, zeroExposureShare: 0, newcomerCoverage: 0, viableCoverage: 0, lorenz: [], membersWithProposal: 0, eligibleMembers: 0 },
  emptyStates: 0, emptyStatesByReason: {},
  search: {} as EngineRunSummary["search"], searchOutcomes: [], timingsMs: {},
  top: [{ key: id, generator: "g", participants: participants as EngineRunSummary["top"][number]["participants"], score: 1, eligible: true, selected: true, components: {} as EngineRunSummary["top"][number]["components"] }],
  proposalIds: [],
});

test("configurations whose ids join to the same comma string are different configurations", () => {
  const diff = runDiff(summary("a", ["a,b", "c"]), summary("b", ["a", "b,c"]));
  expect(diff.top.kept).toBe(0);
  expect(diff.top.added.map((t) => t.participants)).toEqual([["a", "b,c"]]);
  expect(diff.top.removed.map((t) => t.participants)).toEqual([["a,b", "c"]]);
});

test("the same participant set in another order is kept", () => {
  const diff = runDiff(summary("a", ["x", "y"]), summary("b", ["y", "x"]));
  expect(diff.top.kept).toBe(1);
  expect(diff.top.added).toEqual([]);
  expect(diff.top.removed).toEqual([]);
});
