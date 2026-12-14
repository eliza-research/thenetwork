import { describe, expect, test } from "vitest";
import { scoreCandidateForRole } from "../src/hiring/ranker-guard.ts";

describe("corp-ranker-nice-required-overlap", () => {
  test("corp-ranker-nice-required-overlap", () => {
    const cand = { candidateId: "c1", city: "nyc", skills: ["go"], seniority: "mid", minCompCents: 0, acceptsRemote: true } as never; const role = { roleId: "r1", employerId: "e1", companyName: "Co", title: "Eng", city: "nyc", workMode: "remote", compMinCents: 0, compMaxCents: 0, requiredSkills: ["go"], niceSkills: ["go"], seniority: "mid", department: "eng", sourceAts: "direct_intake", canonicalUrl: "https://example.com", verifiedEmployer: true } as never; const plain = { ...(role as object), niceSkills: [] } as never; expect(scoreCandidateForRole(cand, role).scoreBps).toBe(scoreCandidateForRole(cand, plain).scoreBps);
    const distinct = { ...(role as object), niceSkills: ["rust"] } as never; expect(scoreCandidateForRole(cand, distinct).scoreBps).toBeLessThan(scoreCandidateForRole(cand, role).scoreBps);
  });
});
