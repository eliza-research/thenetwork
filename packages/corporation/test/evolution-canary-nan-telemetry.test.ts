import { describe, expect, test } from "vitest";
import { SelfEvolutionEngine } from "../src/self-evolution.ts";

function runningCanary() {
  const engine = new SelfEvolutionEngine();
  const clustered = engine.clusterDemand({
    topic: "telemetry_format", summary: "Fix structured log timestamp field.",
    clusterSize: 26, changedPaths: ["packages/core/src/telemetry.ts"],
  });
  if (!clustered.ok) throw new Error(clustered.code);
  const id = clustered.proposal.proposalId;
  const approved = engine.approveHumanScope(id, {
    threatModelComplete: true,
    alternativeDesigns: ["log_timestamp_minimal", "log_timestamp_schema"],
    ceoCtoApprover: "ceo_cto_dana", complianceApprover: "compliance_elena", priorHalfYearCount: 0,
  });
  if (!approved.ok) throw new Error(approved.code);
  if (!engine.synthesizeSpecPatch(id, "log fix").ok) throw new Error("synthesize");
  if (!engine.verifyGates(id, { quintPassed: true, dafnyPassed: true, simPassed: true, securityPassed: true }).ok) throw new Error("gates");
  if (!engine.deployCanary(id).ok) throw new Error("deploy");
  return { engine, id };
}

describe("advanceCanary non-finite telemetry", () => {
  test("NaN error/invariant telemetry does not advance traffic as a healthy window", () => {
    const { engine, id } = runningCanary();
    const before = engine.getProposal(id)!;
    const res = engine.advanceCanary(id, { errorRate: NaN, invariantViolations: NaN, http429Rate: NaN });
    expect(res.ok).toBe(true);
    const after = engine.getProposal(id)!;
    expect(after.canaryStageIndex).toBe(before.canaryStageIndex);
    expect(after.canaryTrafficPct).toBe(before.canaryTrafficPct);
    expect(after.state.phase).not.toBe("EvoCanaryHealthy");
  });

  test("finite clean telemetry still advances", () => {
    const { engine, id } = runningCanary();
    const before = engine.getProposal(id)!;
    expect(engine.advanceCanary(id, { errorRate: 0, invariantViolations: 0 }).ok).toBe(true);
    expect(engine.getProposal(id)!.canaryStageIndex).toBe(before.canaryStageIndex + 1);
  });
});
