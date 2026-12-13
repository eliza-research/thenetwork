import { describe, expect, it } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { TreasuryEngine } from "../src/treasury.ts";

const START_MS = Date.UTC(2026, 11, 6, 16, 0, 0);
const evidence = (personId: string) => ({ personId, birthDate: "1990-01-01" });

describe("treasury identity ids are trimmed", () => {
  it("proposal/voter pairs that concatenate to the same string are distinct votes", () => {
    const treasury = new TreasuryEngine({ clock: new SimClock(START_MS) });
    const vote = (proposalId: string, voterId: string) => treasury.castAssemblyVote({
      proposalId, voterId, voterAge: 36, ageEvidence: evidence(voterId.trim()),
      tenureDays: 90, hasVerifiedIrlOrWork: true, delegatedVoteBps: 10, choice: "for",
    });
    expect(vote("a::b", "c").ok).toBe(true);
    expect(vote("a", "b::c").ok).toBe(true);
    // The same voter with padded id is still the same voter.
    const again = vote("a::b", " c ");
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.code).toBe("ALREADY_VOTED");
  });

  it("a whitespace-padded holder id cannot split grants past the vote cap", () => {
    const treasury = new TreasuryEngine({ clock: new SimClock(START_MS) });
    const grant = (holderId: string) => treasury.issueUnits({
      holderId, poolSide: "PatronPool", holderKind: "HumanHolder",
      holderAge: 36, ageEvidence: evidence(holderId.trim()), grantBps: 50,
    });
    expect(grant("h1").ok).toBe(true);
    const second = grant(" h1 ");
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.code).toBe("VOTE_CAP_EXCEEDED");
    expect(treasury.getHolder(" h1 ")?.totalVoteBps).toBe(50);
  });
});
