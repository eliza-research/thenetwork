import { describe, expect, test } from "vitest";
import { scoreCandidateForRole } from "../src/hiring/ranker-guard.ts";

describe("corp-ranker-seniority-prototype", () => {
  test("corp-ranker-seniority-prototype", () => {
    const role = { roleId: "r1", employerId: "e1", companyName: "Co", title: "Eng", city: "nyc", workMode: "remote", compMinCents: 0, compMaxCents: 0, requiredSkills: [], niceSkills: [], seniority: "mid", department: "eng", sourceAts: "direct_intake", canonicalUrl: "https://example.com", verifiedEmployer: true } as never;
    const cand = { candidateId: "c1", city: "nyc", skills: [], seniority: "constructor", minCompCents: 0, acceptsRemote: true } as never;
    expect(scoreCandidateForRole(cand, role).scoreBps).toBe(scoreCandidateForRole({ ...(cand as object), seniority: "mid" } as never, role).scoreBps);
  });
});
