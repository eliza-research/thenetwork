import { describe, expect, it } from "vitest";
import { buildCareerSnapshot, CAREER_WORLD_START, type CareerNetworkState } from "../src/apps/career/snapshot.ts";
import { generateCareerPopulation } from "../src/apps/career/persona.ts";

describe("buildCareerSnapshot resilience and isolation guards", () => {
  it("skips jobs with missing companies, handles non-remote jobs missing area, and clamps negative openings / non-finite urgency", () => {
    const pop = generateCareerPopulation({ seed: 21, perCity: 3, jobsPerCity: 3 });
    const realJob = pop.jobs[0]!;
    const orphanJob = { ...realJob, id: "job-orphan", company: "missing-company", postedWeek: 0 };
    const noAreaJob = {
      ...realJob,
      id: "job-no-area",
      mode: "hybrid" as const,
      area: undefined,
      openings: 2,
      urgency: Number.NaN,
      postedWeek: 0,
    };
    const candWithUnknownFamily = {
      ...pop.candidates[0]!,
      id: "cand-custom-fam",
      joinWeek: 0,
      stated: {
        ...pop.candidates[0]!.stated,
        families: ["custom_biotech"],
      },
    };

    const state: CareerNetworkState = {
      now: CAREER_WORLD_START,
      week: 0,
      interactions: [],
      recentProposals: [],
      safetyHolds: [],
      edges: [],
      feedbackFacets: [{ id: "fb-1", memberId: candWithUnknownFamily.id, kind: "skill", value: "TS", tags: ["ts"], scope: "matchable", provenance: "said", confidence: 0.9 }],
      hired: new Set(),
      exited: new Set(),
      openings: new Map([[noAreaJob.id, -3]]),
      deadlineWeeks: [6, 4, 2],
      feedback: [],
    };

    const snap = buildCareerSnapshot(
      { ...pop, candidates: [candWithUnknownFamily], jobs: [orphanJob, noAreaJob] },
      state,
    );

    expect(snap.members.some(m => m.id === "job-orphan")).toBe(false);
    expect(snap.members.some(m => m.id === "job-no-area")).toBe(true);

    const modeFacet = snap.facets.find(f => f.memberId === "job-no-area" && f.value === "Hybrid");
    expect(modeFacet).toBeDefined();

    const headcountFacet = snap.facets.find(f => f.memberId === "job-no-area" && f.value === "Headcount");
    expect(headcountFacet?.tags).toContain("career:openings:0");

    const fillByFacet = snap.facets.find(f => f.memberId === "job-no-area" && f.value === "Fill-by date");
    expect(fillByFacet?.tags[0]).toMatch(/^career:fill_by:\d+$/);

    const goalFacet = snap.facets.find(f => f.memberId === "cand-custom-fam" && f.kind === "goal");
    expect(goalFacet?.value).toBe("Target: custom biotech");

    // Feedback facets and recentProposals are cloned rather than aliased
    const snapFb = snap.facets.find(f => f.id === "fb-1");
    snapFb?.tags.push("mutated");
    expect(state.feedbackFacets[0]!.tags).toEqual(["ts"]);
    expect(snap.recentProposals).not.toBe(state.recentProposals);
  });
});
