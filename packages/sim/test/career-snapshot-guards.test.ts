import { REALISM_V2, runCareerWorld } from "../src/apps/career/world.ts";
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

it("runCareerWorld closes a non-finite urgency role at the same fill-by deadline advertised in snapshot", async () => {
  const pop = generateCareerPopulation({ seed: 21, perCity: 3, jobsPerCity: 3 });
  const job = { ...pop.jobs[0]!, postedWeek: 0, openings: 2, urgency: Number.NaN };
  const fillByDay = CAREER_WORLD_START / 86_400_000 + 4 * 7;
  const weeks: Array<{ fillBy: string | undefined; status: string | undefined }> = [];
  const run = await runCareerWorld({
    seed: 21,
    weeks: 5,
    pop: { ...pop, jobs: [job] },
    realism: {
      ...REALISM_V2,
      timing: { ...REALISM_V2.timing!, deadlineWeeks: [6, 4, 2], externalFill: 0 },
    },
    matcher: {
      name: "observe",
      blindReview: true,
      propose({ snapshot }) {
        weeks.push({
          fillBy: snapshot.facets.find((facet) => facet.memberId === job.id && facet.value === "Fill-by date")?.tags[0],
          status: snapshot.intents.find((intent) => intent.memberId === job.id)?.status,
        });
        return [];
      },
    },
  });

  expect(weeks[0]?.fillBy).toBe(`career:fill_by:${fillByDay}`);
  expect(weeks[3]?.status).toBe("active");
  expect(weeks[4]?.status).toBe("closed");
  expect(run.closed.deadline).toBe(1);
});
