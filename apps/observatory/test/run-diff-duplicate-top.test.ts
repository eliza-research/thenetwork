import { expect, test } from "vitest";
import { runDiff } from "../src/runDiff.ts";
import type { EngineRunSummary } from "../src/types.ts";

const top = (generator: string, participants: string[], score: number) => ({
  key: `${generator}-${participants.join("-")}`,
  generator,
  participants: participants as EngineRunSummary["top"][number]["participants"],
  score,
  eligible: true,
  selected: true,
  components: {} as EngineRunSummary["top"][number]["components"],
});

const summary = (id: string, entries: ReturnType<typeof top>[]): EngineRunSummary => ({
  id, at: 0, engineVersion: "test", proposals: 1, wallMs: 0,
  funnel: { generated: 0, passedHardFilters: 0, deduped: 0, eligible: 0, belowThreshold: 0, budgetSkips: 0, selected: 0, exploration: 0, dealbreakers: 0 },
  byGenerator: {}, proposalsByGenerator: {}, rejectedBy: {}, memberFunnel: {},
  fairness: { gini: 0, top10Share: 0, zeroExposureShare: 0, newcomerCoverage: 0, viableCoverage: 0, lorenz: [], membersWithProposal: 0, eligibleMembers: 0 },
  emptyStates: 0, emptyStatesByReason: {},
  search: {} as EngineRunSummary["search"], searchOutcomes: [], timingsMs: {},
  top: entries,
  proposalIds: [],
});

test("the same people found by two generators are one added configuration", () => {
  const a = summary("a", [top("g1", ["x", "y"], 0.9)]);
  const b = summary("b", [top("g1", ["x", "y"], 0.9), top("g2", ["y", "x"], 0.8), top("g1", ["p", "q"], 0.7), top("g2", ["q", "p"], 0.6)]);
  const diff = runDiff(a, b);
  expect(diff.top.kept).toBe(1);
  expect(diff.top.added.map(t => t.generator)).toEqual(["g1"]);
  expect(diff.top.removed).toEqual([]);
});

test("a configuration repeated in the earlier run is removed once", () => {
  const a = summary("a", [top("g1", ["p", "q"], 0.7), top("g2", ["q", "p"], 0.6)]);
  const b = summary("b", []);
  const diff = runDiff(a, b);
  expect(diff.top.kept).toBe(0);
  expect(diff.top.added).toEqual([]);
  expect(diff.top.removed.map(t => t.generator)).toEqual(["g1"]);
});
