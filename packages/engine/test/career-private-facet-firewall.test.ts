import { DAY, type Intent } from "@thenetwork/core";
import { describe, expect, test } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { gigMemberReason, gigOf, gigWorkerOf } from "../src/packs/career/gig.ts";
import { CAREER_ENGINE_CONFIG, careerPack } from "../src/packs/career/index.ts";
import { candidateOf, jobOf } from "../src/packs/career/profile.ts";
import { GIG_INTENT, GIG_SEARCH_INTENT, SAFETY, SEARCH_INTENT, JOB_INTENT, T } from "../src/packs/career/schema.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";
import { World } from "../src/world.ts";

const NOW = Date.UTC(2026, 10, 27, 12, 0, 0);

describe("career pack private-facet firewall", () => {
  test("an agent_private safety or exclusion facet contributes only its safety/exclusion tags", () => {
    const input = emptyInput(NOW);
    input.members.push(
      baseMember("cand1", { homeCity: "nyc", apps: ["career"] }),
      baseMember("job1", { homeCity: "nyc", apps: ["career"] }),
      baseMember("gig1", { homeCity: "nyc", apps: ["career"] }),
      baseMember("work1", { homeCity: "nyc", apps: ["career"] }),
    );
    input.facets.push(
      // Candidate: the private boundary facet may carry the exclusion, nothing else.
      facet("cand1", 0, "fact", "Candidate", [`${T.entity}candidate`, `${T.family}data_analyst`, `${T.seniority}3`], "matchable"),
      facet("cand1", 1, "boundary", "Do not show me to my current employer",
        [`${T.exclude}acme_inc`, `${T.skill}sql:5`, `${T.floor}200`], "agent_private"),
      // Job seat: the private safety facet may carry the scam cue, not the company.
      facet("job1", 0, "fact", "Job", [`${T.entity}job`, `${T.family}data_analyst`, `${T.seniority}3`,
        `${T.pay}90-130`, `${T.openings}1`, `${T.mode}remote`], "matchable"),
      facet("job1", 1, "fact", "Company: Acme Inc", [SAFETY.scam, `${T.company}acme_inc`], "agent_private"),
      // Gig: the private safety facet may not supply the rate or required skills.
      facet("gig1", 0, "fact", "Gig", [`${T.entity}gig`, `${T.gigCategory}photography`,
        `${T.mode}remote`, `${T.openings}1`], "matchable"),
      facet("gig1", 1, "fact", "Intake flag", [SAFETY.discriminatoryRequest,
        `${T.gigRate}hourly:6000-8000`, `${T.must}portraits:2`], "agent_private"),
      // Gig worker: the private safety facet may not supply the floor or skills.
      facet("work1", 0, "fact", "Worker", [`${T.entity}gig_worker`, `${T.gigCategory}photography`,
        `${T.mode}remote`], "matchable"),
      facet("work1", 1, "fact", "Intake flag", [SAFETY.discriminatoryRequest,
        `${T.gigFloor}hourly:5000`, `${T.skill}portraits:3`], "agent_private"),
    );
    const intent = (memberId: string, objective: string, details: string): Intent => ({
      id: `${memberId}-i`, memberId, app: "career", objective, details,
      category: "professional" as const, horizonDays: 30, status: "active" as const, createdAt: NOW - DAY,
    });
    input.intents.push(
      intent("cand1", "Find a data role", SEARCH_INTENT),
      intent("job1", "Hire: Data Analyst", JOB_INTENT),
      intent("gig1", "Gig: Portraits", GIG_INTENT),
      intent("work1", "Find gigs in photography", GIG_SEARCH_INTENT),
    );

    const w = new World(input, resolveConfig(CAREER_ENGINE_CONFIG), localEmbed, careerPack);

    const cand = candidateOf(w, "cand1")!;
    expect([...cand.excluded]).toEqual(["acme_inc"]);
    expect(cand.skills.has("sql")).toBe(false);
    expect(cand.floor).toBeUndefined();

    const job = jobOf(w, "job1")!;
    expect(job.scamCue).toBe(true);
    expect(job.company).toBeUndefined();
    expect(job.companyName).toBeUndefined();

    const gig = gigOf(w, "gig1")!;
    expect(gig.rateMinCents).toBeUndefined();
    expect(gig.skills).toEqual([]);
    expect(gigMemberReason(w, "gig1")).toBe("no_gig_rate");

    const worker = gigWorkerOf(w, "work1")!;
    expect(worker.floors).toEqual({});
    expect(worker.skills.has("portraits")).toBe(false);
  });
});
