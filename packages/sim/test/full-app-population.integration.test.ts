import { expect, test } from "vitest";
import { buildFullAppPopulation } from "../src/fullAppActors.ts";

test.each([
  { cities: ["nyc", "sf", "la", "chicago", "miami"] as const, phase1Count: 62 },
  { cities: ["sf", "nyc"] as const, phase1Count: 48 },
  { cities: ["nyc"] as const, phase1Count: 48 },
])("the first campaign can recruit local pairs on all four apps in $cities", ({ cities, phase1Count }) => {
  const { phase1Prospects, phase2OrganicPool } = buildFullAppPopulation({ seed: 1, cities, phase1Count });
  const local = phase1Prospects.filter(actor => actor.city === cities[0]);
  const daters = local.filter(actor => actor.primaryApp === "love");
  expect(daters.some(a => daters.some(b =>
    a !== b && a.loveSeeks?.includes(b.gender) && b.loveSeeks?.includes(a.gender)
  ))).toBe(true);
  expect(local.filter(actor => actor.primaryApp === "friendship").length).toBeGreaterThanOrEqual(2);
  expect(local.filter(actor => actor.primaryApp === "ntwrk").map(actor => actor.role))
    .toEqual(expect.arrayContaining(["exchange_poster", "exchange_seeker"]));
  expect(local.filter(actor => actor.primaryApp === "career").map(actor => actor.role))
    .toEqual(expect.arrayContaining(["employer_hiring", "job_seeker"]));
  expect(new Set(phase2OrganicPool.map(actor => actor.city))).toEqual(new Set(cities));
});
