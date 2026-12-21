// spec/careerHireDispatch.md, "Story: Match hiring managers and candidates safely"
import { describe, expect, test } from "vitest";
import { HOUR, type Facet } from "@thenetwork/core";
import { hireSeatCurrent, readHireEvidence } from "../src/career-hire-dispatch.ts";
import { seatIdOf } from "../src/jobs.ts";
import { SAFETY } from "../../engine/src/packs/career/schema.ts";
import { gigSeatIdOf } from "../../engine/src/packs/career/seats.ts";

const NOW = Date.UTC(2026, 9, 10, 15, 0, 0);

function baseJobRecords(extraFacets: Facet[] = []) {
  return {
    intents: [
      { id: "post-1", app: "career" as const, memberId: "mgr1", objective: "Hire: Backend", category: "professional" as const, details: "career:job", horizonDays: 30, status: "active" as const, createdAt: NOW - HOUR },
      { id: "search-1", app: "career" as const, memberId: "cand1", objective: "Find Backend", category: "professional" as const, details: "career:search", horizonDays: 30, status: "active" as const, createdAt: NOW - HOUR },
    ],
    facets: [
      { id: "f1", app: "career" as const, memberId: "mgr1", kind: "fact" as const, value: "Acme", tags: ["career:company:acme", "career:verified"], scope: "matchable" as const, provenance: "said" as const, confidence: 1, status: "confirmed" as const },
      { id: "f2", app: "career" as const, memberId: "mgr1", kind: "goal" as const, value: "Backend", tags: ["career:posting:post-1", "career:family:backend", "career:pay:150-200", "career:mode:remote", "career:job_type:full_time", "career:tz:America/New_York", "career:openings:1"], scope: "matchable" as const, provenance: "said" as const, confidence: 1, status: "confirmed" as const },
      { id: "f3", app: "career" as const, memberId: "cand1", kind: "goal" as const, value: "Cand", tags: ["career:entity:candidate", "career:family:backend", "career:mode:remote", "career:job_type:full_time", "career:tz:America/New_York"], scope: "matchable" as const, provenance: "said" as const, confidence: 1, status: "confirmed" as const },
      ...extraFacets,
    ],
  };
}

describe("career-hire-dispatch safety hardening", () => {
  test("readHireEvidence fails closed on non-finite now instead of bypassing validFrom scam facets", () => {
    const seatId = seatIdOf("post-1");
    const records = baseJobRecords([
      {
        id: "scam-1", app: "career" as const, memberId: "mgr1", kind: "fact" as const, value: "flagged",
        tags: [SAFETY.scam], scope: "agent_private" as const, provenance: "inferred" as const,
        confidence: 1, validFrom: NOW - 2 * HOUR,
      },
    ]);
    for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const ev = readHireEvidence(records, { id: seatId, manager: "mgr1" }, "cand1", badNow, false);
      expect(ev).toEqual({ verified: false, companyAllowed: false });
      const gigEv = readHireEvidence(records, { id: gigSeatIdOf("gig-1"), manager: "mgr1" }, "cand1", badNow, false);
      expect(gigEv).toEqual({ verified: false, companyAllowed: false });
    }
  });

  test("readHireEvidence job path rejects candidates flagged with SAFETY.scam or SAFETY.fakeCandidate", () => {
    const seatId = seatIdOf("post-1");
    for (const safetyTag of [SAFETY.scam, SAFETY.fakeCandidate]) {
      const records = baseJobRecords([
        {
          id: `flag-${safetyTag}`, app: "career" as const, memberId: "cand1", kind: "fact" as const, value: "flagged",
          tags: [safetyTag], scope: "agent_private" as const, provenance: "inferred" as const,
          confidence: 1,
        },
      ]);
      const ev = readHireEvidence(records, { id: seatId, manager: "mgr1" }, "cand1", NOW, false);
      expect(ev.verified).toBe(false);
    }
  });

  test("readHireEvidence fails closed on projected self-match (seat.id === candidate) and blank member IDs", () => {
    const seatId = seatIdOf("post-1");
    const records = baseJobRecords();
    expect(readHireEvidence(records, { id: seatId, manager: "mgr1" }, seatId, NOW, true)).toEqual({
      verified: false, companyAllowed: false,
    });
    expect(readHireEvidence(records, { id: seatId, manager: "   " }, "cand1", NOW, false)).toEqual({
      verified: false, companyAllowed: false,
    });
    expect(readHireEvidence(records, { id: seatId, manager: "mgr1" }, "   ", NOW, false)).toEqual({
      verified: false, companyAllowed: false,
    });
  });

  test("hireSeatCurrent rejects blank/whitespace evidence digests", () => {
    const seatId = seatIdOf("post-1");
    expect(
      hireSeatCurrent(
        { id: seatId, manager: "mgr1", evidence: { search: "   ", posting: "   " } },
        { search: "   ", posting: "   ", verified: true, companyAllowed: true },
      ),
    ).toBe(false);
  });
});
