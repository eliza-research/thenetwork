import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { SelfEvolutionEngine } from "../src/self-evolution.ts";

function makeProposal(engine: SelfEvolutionEngine, proposalId: string) {
  const res = engine.clusterDemand({
    proposalId,
    topic: "running club calendar sync",
    summary: "Adults want recurring calendar invites for weekend running circles",
    clusterSize: 30,
    changedPaths: ["packages/engine/src/packs/network/vocabulary.ts"],
  });
  expect(res.ok).toBe(true);
  return proposalId;
}

describe("self-evolution approver identity folding", () => {
  test("case/whitespace respelling does not create a second scope approver", () => {
    const engine = new SelfEvolutionEngine({ clock: new SimClock(Date.UTC(2026, 11, 13, 5, 0, 0)) });
    const id = makeProposal(engine, "evo_fold_scope");
    const dup = engine.approveHumanScope(id, {
      threatModelComplete: true,
      alternativeDesigns: ["minimal extension", "dedicated module"],
      ceoCtoApprover: "Alice Smith",
      complianceApprover: "alice  smith",
      priorHalfYearCount: 0,
    });
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.code).toBe("DUPLICATE_SCOPE_APPROVER");

    const ok = engine.approveHumanScope(id, {
      threatModelComplete: true,
      alternativeDesigns: ["minimal extension", "dedicated module"],
      ceoCtoApprover: "Alice Smith",
      complianceApprover: "Bob Jones",
      priorHalfYearCount: 0,
    });
    expect(ok.ok).toBe(true);
  });

  test("case respelling does not record a second human approval", () => {
    const engine = new SelfEvolutionEngine({ clock: new SimClock(Date.UTC(2026, 11, 13, 5, 0, 0)) });
    const id = makeProposal(engine, "evo_fold_approval");
    expect(engine.recordHumanApproval(id, { reviewer: "Alice", role: "maintainer" }).ok).toBe(true);
    const dup = engine.recordHumanApproval(id, { reviewer: "alice", role: "ts_compliance_officer" });
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.code).toBe("DUPLICATE_REVIEWER");
    expect(engine.getProposal(id)!.approvals).toHaveLength(1);
  });
});
