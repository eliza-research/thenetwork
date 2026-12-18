import { describe, expect, test } from "vitest";
import { runDiff } from "../src/runDiff.ts";
import type { EngineRunSummary } from "../src/types.ts";

const run = (id: string, participants: string[]): EngineRunSummary => ({
  id, at: 0, engineVersion: "engine-v1", proposals: 1, wallMs: 1,
  funnel: {}, byGenerator: {}, proposalsByGenerator: {}, rejectedBy: {}, memberFunnel: {},
  fairness: { gini: 0, top10Share: 0, zeroExposureShare: 0, newcomerCoverage: 1, viableCoverage: 1, lorenz: [], membersWithProposal: 2, eligibleMembers: 2 },
  emptyStates: 0, emptyStatesByReason: {},
  search: {} as EngineRunSummary["search"], searchOutcomes: [], timingsMs: {},
  top: [{ key: id, generator: "g", participants, score: 1, eligible: true, selected: true, components: {} as never }],
  proposalIds: [],
}) as unknown as EngineRunSummary;

describe("run diff configuration key", () => {
  test("a comma inside one participant id does not forge another participant set", () => {
    const diff = runDiff(run("a", ["a,b", "c"]), run("b", ["a", "b,c"]));
    expect(diff.top.kept).toBe(0);
    expect(diff.top.added).toHaveLength(1);
    expect(diff.top.removed).toHaveLength(1);
  });

  test("the same participant set in another order is kept", () => {
    const diff = runDiff(run("a", ["a", "b"]), run("b", ["b", "a"]));
    expect(diff.top.kept).toBe(1);
    expect(diff.top.added).toHaveLength(0);
    expect(diff.top.removed).toHaveLength(0);
  });
});
