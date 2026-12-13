import { describe, expect, test } from "vitest";
import { TreasuryEngine } from "../src/treasury.ts";
describe("TreasuryEngine assembly vote lookup trimming", () => {
  test("padded proposal id returns its votes", () => {
    const treasury = new TreasuryEngine();
    const vote = treasury.castAssemblyVote({
      proposalId: "prop1", voterId: "vet_member", voterAge: 28,
      tenureDays: 90, hasVerifiedIrlOrWork: true, delegatedVoteBps: 10, choice: "for",
    });
    expect(vote.ok).toBe(true);
    expect(treasury.getAssemblyVotes(" prop1 ")).toHaveLength(1);
    expect(treasury.getAssemblyVotes("  ")).toHaveLength(1);
    expect(treasury.getAssemblyVotes("other")).toHaveLength(0);
  });
});
