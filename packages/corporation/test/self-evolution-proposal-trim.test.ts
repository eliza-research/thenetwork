import { describe, expect, test } from "vitest";
import { SelfEvolutionEngine } from "../src/self-evolution.ts";
describe("SelfEvolutionEngine proposal trimming", () => {
  test("padded ids cluster, read, approve and dedupe", () => {
    const engine = new SelfEvolutionEngine();
    const clustered = engine.clusterDemand({
      proposalId: " evo1 ", topic: "protected_age_patch",
      summary: "Update protected policy rule", clusterSize: 28,
      changedPaths: ["packages/core/src/policy.ts"],
    });
    expect(clustered.ok).toBe(true);
    if (clustered.ok) expect(clustered.proposal.proposalId).toBe("evo1");
    expect(engine.getProposal(" evo1 ")?.proposalId).toBe("evo1");
    expect(engine.clusterDemand({
      proposalId: "evo1", topic: "protected_age_patch",
      summary: "Update protected policy rule", clusterSize: 28,
      changedPaths: ["packages/core/src/policy.ts"],
    }).ok).toBe(false);
    expect(engine.approveHumanScope(" evo1 ", {
      threatModelComplete: true, alternativeDesigns: ["alt_a", "alt_b"],
      ceoCtoApprover: "founder_ceo", complianceApprover: "compliance_officer",
      priorHalfYearCount: 0,
    }).ok).toBe(true);
    const abort = engine.abortCanary(" evo1 ", "not running yet");
    expect(abort.ok).toBe(false);
    if (!abort.ok) expect(abort.code).toBe("CANARY_NOT_RUNNING");
  });
});
