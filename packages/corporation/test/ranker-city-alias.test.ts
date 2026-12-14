import { describe, expect, it } from "vitest";
import { scoreCandidateForRole, type CandidateScoringProfile, type PaymentBlindRoleDto } from "../src/hiring/ranker-guard.ts";

const candidate = (city: string): CandidateScoringProfile => ({
  candidateId: "cand-1", city, skills: ["typescript"], seniority: "staff", minCompCents: 0, acceptsRemote: false,
});
const role = (city: string): PaymentBlindRoleDto => ({
  roleId: "role-1", employerId: "emp-1", companyName: "Acme", title: "Engineer", city,
  workMode: "onsite", compMinCents: 0, compMaxCents: 0, requiredSkills: ["typescript"], niceSkills: [],
  seniority: "staff", department: "engineering", sourceAts: "ashby",
  canonicalUrl: "https://jobs.ashbyhq.com/acme/1", verifiedEmployer: true,
});

describe("scoreCandidateForRole city", () => {
  it("matches city spellings of the same place", () => {
    const same = scoreCandidateForRole(candidate("New York"), role("New York")).scoreBps;
    expect(scoreCandidateForRole(candidate("nyc"), role("New York, NY")).scoreBps).toBe(same);
    expect(scoreCandidateForRole(candidate("SF"), role("San Francisco, CA")).scoreBps).toBe(same);
    expect(scoreCandidateForRole(candidate("Los Angeles"), role("la")).scoreBps).toBe(same);
    expect(scoreCandidateForRole(candidate("Chicago"), role("Miami")).scoreBps).toBe(same - 500);
    expect(scoreCandidateForRole(candidate("Portland, OR"), role("Portland, ME")).scoreBps).toBe(same - 500);
    expect(scoreCandidateForRole(candidate("Kansas City, KS"), role("Kansas City, MO")).scoreBps).toBe(same - 500);
  });
});
