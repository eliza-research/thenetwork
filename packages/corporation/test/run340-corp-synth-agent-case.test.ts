import { describe, expect, test } from "vitest";
import { SelfEvolutionEngine } from "../src/self-evolution.ts";
import { HumanGatedSynthesizer } from "../src/self-evolution/synthesizer.ts";

describe("corp-synth-agent-case", () => {
  test("corp-synth-agent-case", () => {
    const engine = new SelfEvolutionEngine();
    const clustered = engine.clusterDemand({ topic: "boat clubs", summary: "cluster", clusterSize: 30, changedPaths: ["packages/engine/src/packs/network/vocabulary.ts"] } as never);
    expect(clustered.ok).toBe(true);
    const synth = new HumanGatedSynthesizer({ engine });
    const memo = { proposal: clustered.ok ? clustered.proposal : undefined, threatModel: { phaseAComplete: true }, alternativeDesigns: [{ name: "a" }, { name: "b" }, { name: "c" }, { name: "d" }, { name: "e" }], regulatoryFootprint: { highRiskReasons: [] }, topic: "boat clubs", changedPaths: [] };
    const res = synth.synthesizeApprovedProposal({ memo, scopeLock: { humanScopeApproved: true, ceoCtoApprover: "ceo", complianceApprover: "comp", lockJsonDigest: "d", halfYearKey: "2026-H2" }, candidateSpecPath: "spec/x.md", prototypePreviewId: "p1", author: { authorAgentId: "Agent-1", diffSummary: "d", reproTestPath: "test/a.ts" }, verifier: { verifierAgentId: "agent-1", independentTestPath: "test/b.ts", independentAssertionsCount: 3, adversarialChecksPassed: true, gates: {} } } as never);
    expect(res.ok).toBe(false); if (!res.ok) expect(res.code).toBe("SAME_AGENT_ROLE_VIOLATION");
  });
});
