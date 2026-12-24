import { describe, expect, test } from "vitest";
import { DAY, fromLocal } from "@thenetwork/core";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";
import { World } from "../src/world.ts";
import { careerPack } from "../src/packs/career/index.ts";
import { careerVectors } from "../src/packs/career/match.ts";
import { JOB_INTENT, SEARCH_INTENT, T } from "../src/packs/career/schema.ts";

const NOW = fromLocal(2026, 11, 16, 10, "America/New_York");

function hireValue(interactions: ReturnType<typeof emptyInput>["interactions"]): number {
  const input = emptyInput(NOW);
  input.members.push(
    baseMember("j1", { homeCity: "nyc", apps: ["career"] }),
    baseMember("c1", { homeCity: "nyc", apps: ["career"] }),
    baseMember("c2", { homeCity: "nyc", apps: ["career"] }),
    baseMember("c3", { homeCity: "nyc", apps: ["career"] }),
  );
  input.facets.push(
    facet("j1", 0, "fact", "Job", [`${T.entity}job`, `${T.company}acme`, T.verified, `${T.family}eng`, `${T.seniority}3`, `${T.pay}100-120`, `${T.mode}remote`, `${T.openings}2`, `${T.must}python:3`]),
    facet("c1", 0, "fact", "Cand", [`${T.entity}candidate`, `${T.family}eng`, `${T.seniority}3`, `${T.floor}110`, `${T.mode}remote`, `${T.auth}yes`, `${T.skill}python:4`]),
    facet("c3", 0, "fact", "Cand3", [`${T.entity}candidate`, `${T.family}eng`, `${T.seniority}3`, `${T.floor}110`, `${T.mode}remote`, `${T.auth}yes`, `${T.skill}python:4`]),
    facet("c2", 0, "fact", "Cand2", [`${T.entity}candidate`, `${T.family}eng`, `${T.seniority}3`, `${T.floor}110`, `${T.mode}remote`, `${T.auth}yes`, `${T.skill}python:4`]),
  );
  input.intents.push(
    { id: "ij1", memberId: "j1", app: "career", category: "professional", objective: "Hire: Eng", details: JOB_INTENT, status: "active", createdAt: NOW - 10 * DAY, horizonDays: 60 },
    { id: "ic1", memberId: "c1", app: "career", category: "professional", objective: "Find role", details: SEARCH_INTENT, status: "active", createdAt: NOW - 10 * DAY, horizonDays: 60 },
  );
  input.interactions = interactions;
  const w = new World(input, resolveConfig({ cities: ["nyc"] }), localEmbed, careerPack);
  return careerVectors.packValue!(w, w.match.profileIn("c1", "Hire")!, w.match.profileIn("j1", "Hire")!);
}

describe("employer responsiveness feedback rows", () => {
  test("two feedback rows for one completed interview count as one application", () => {
    const none = hireValue([]);
    const oneInterviewTwoFeedbackRows = hireValue([
      { id: "opp1:fb:c2", kind: "intro", category: "professional", participants: ["j1", "c2"], at: NOW - 2 * DAY, outcome: "completed", hireAcceptedAt: NOW - 3 * DAY },
      { id: "opp1:fb:j1", kind: "intro", category: "professional", participants: ["j1", "c2"], at: NOW - DAY, outcome: "completed" },
    ]);
    // A single sent application is below the responsiveness sample floor,
    // so it must not earn the responsive-employer bonus yet.
    expect(oneInterviewTwoFeedbackRows).toBe(none);
  });

  test("two distinct answered applications still earn the bonus", () => {
    const none = hireValue([]);
    const two = hireValue([0, 1].flatMap(i => [
      { id: `opp${i}:fb:c2`, kind: "intro" as const, category: "professional" as const, participants: ["j1", "c2"], at: NOW - (2 + i) * DAY, outcome: "completed" as const },
      { id: `opp${i}:fb:j1`, kind: "intro" as const, category: "professional" as const, participants: ["j1", "c2"], at: NOW - (2 + i) * DAY, outcome: "completed" as const },
    ]));
    expect(two).toBeGreaterThan(none);
  });

  test("two candidates on the same opportunity count as two applications", () => {
    const none = hireValue([]);
    const twoCandidates = hireValue([
      { id: "opp1:fb:c2", kind: "intro", category: "professional", participants: ["j1", "c2"], at: NOW - 2 * DAY, outcome: "completed" },
      { id: "opp1:fb:j1", kind: "intro", category: "professional", participants: ["j1", "c2"], at: NOW - 2 * DAY, outcome: "completed" },
      { id: "opp1:fb:c3", kind: "intro", category: "professional", participants: ["j1", "c3"], at: NOW - DAY, outcome: "completed" },
      { id: "opp1:fb:j1b", kind: "intro", category: "professional", participants: ["j1", "c3"], at: NOW - DAY, outcome: "completed" },
    ]);
    // sent=2, answered=2 clears the sample floor and earns the bonus;
    // collapsing both candidates into one application would not.
    expect(twoCandidates).toBeGreaterThan(none);
  });

  test("one answered and one unanswered candidate on one opportunity earn no bonus", () => {
    const none = hireValue([]);
    const mixed = hireValue([
      { id: "opp1:fb:c2", kind: "intro", category: "professional", participants: ["j1", "c2"], at: NOW - 2 * DAY, outcome: "completed" },
      { id: "opp1:fb:c3", kind: "intro", category: "professional", participants: ["j1", "c3"], at: NOW - DAY, acceptedBy: ["c3"] },
    ]);
    // sent=2, answered=1 is a 0.5 rate: no bonus, no penalty.
    expect(mixed).toBe(none);
  });
});
