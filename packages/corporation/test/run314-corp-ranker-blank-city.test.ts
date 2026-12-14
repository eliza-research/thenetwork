import { describe, expect, test } from "vitest";
import { scoreCandidateForRole } from "../src/hiring/ranker-guard.ts";

describe("corp-ranker-blank-city", () => {
  test("corp-ranker-blank-city", () => {
    const role = { roleId: "r1", employerId: "e1", companyName: "Co", title: "Eng", city: "  ", workMode: "onsite", compMinCents: 0, compMaxCents: 0, requiredSkills: [], niceSkills: [], seniority: "mid", department: "eng", sourceAts: "direct_intake", canonicalUrl: "https://example.com", verifiedEmployer: true } as never;
    const cand = { candidateId: "c1", city: "", skills: [], seniority: "mid", minCompCents: 0, acceptsRemote: false } as never;
    const inCity = { ...(cand as object), city: "nyc" } as never; const nycRole = { ...(role as object), city: "NYC" } as never;
    expect(scoreCandidateForRole(cand, role).scoreBps).toBe(scoreCandidateForRole(inCity, nycRole).scoreBps - 500);
  });
});
