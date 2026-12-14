import { describe, expect, test } from "vitest";
import { scoreCandidateForRole } from "../src/hiring/ranker-guard.ts";

describe("corp-ranker-skill-whitespace", () => {
  test("corp-ranker-skill-whitespace", () => {
    const role = { roleId: "r1", employerId: "e1", companyName: "Co", title: "Eng", city: "NYC", workMode: "remote", compMinCents: 0, compMaxCents: 0, requiredSkills: ["machine  learning"], niceSkills: [], seniority: "mid", department: "eng", sourceAts: "direct_intake", canonicalUrl: "https://example.com", verifiedEmployer: true } as never;
    const cand = { candidateId: "c1", city: "NYC", skills: ["machine learning"], seniority: "mid", minCompCents: 0, acceptsRemote: true } as never;
    const miss = { candidateId: "c1", city: "NYC", skills: ["cooking"], seniority: "mid", minCompCents: 0, acceptsRemote: true } as never;
    expect(scoreCandidateForRole(cand, role).scoreBps).toBeGreaterThan(scoreCandidateForRole(miss, role).scoreBps);
  });
});
