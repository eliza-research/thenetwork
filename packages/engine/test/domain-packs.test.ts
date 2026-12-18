import { describe, expect, test } from "vitest";
import {
  aestheticReadAllowed,
  CAREER_ENGINE_CONFIG,
  careerCapitalAllowed,
  careerPack,
  lovePack,
  loveProfiles,
  friendshipPack,
  humanVectorOf,
  localEmbed,
  makeLovePack,
  resolveConfig,
  VERTICAL_KERNELS,
  verticalKernelFor,
  World,
} from "../src/index.ts";
import { candidateOf, jobOf } from "../src/packs/career/profile.ts";
import { JOB_INTENT, SEARCH_INTENT, T } from "../src/packs/career/schema.ts";
import { appearanceFacet } from "../src/packs/love/appearance.ts";
import { friendshipInfo } from "../src/packs/friendship/info.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";

describe("relationship domain packs", () => {
  test("the engine registry uses the same ids as the membership domains", () => {
    expect(lovePack.id).toBe("love");
    expect(makeLovePack().id).toBe("love");
    expect(careerPack.id).toBe("career");
    expect(friendshipPack.id).toBe("friendship");
  });

  test("vertical kernels and aesthetic/capital guards isolate the domains", () => {
    expect(verticalKernelFor("love")).toBe(VERTICAL_KERNELS.love);
    expect(verticalKernelFor("career")).toBe(VERTICAL_KERNELS.career);
    expect(verticalKernelFor("friendship")).toBe(VERTICAL_KERNELS.friendship);

    expect(aestheticReadAllowed(true, 28)).toBe(true);
    expect(aestheticReadAllowed(false, 28)).toBe(false);
    expect(aestheticReadAllowed(true, 17)).toBe(false);

    expect(careerCapitalAllowed("domain_craft")).toBe(true);
    expect(careerCapitalAllowed("work_style")).toBe(true);
    expect(careerCapitalAllowed("economic")).toBe(false);
    expect(careerCapitalAllowed("aesthetic")).toBe(false);
  });

  test("love profile reads preferences and private dealbreakers", () => {
    const inp = emptyInput();
    inp.members.push(baseMember("m1", { homeCity: "nyc", prefs: { romanceOptIn: true, categoriesOptIn: ["romance"] } }));
    inp.facets.push(facet("m1", 0, "preference", "Dating prefs", [
      "romance:is:woman",
      "romance:seeks:man",
      "romance:age:25-35",
      `love:zip:11222`,
      `love:max_miles:10`,
      `love:goal:long_term`,
      `love:dealbreaker:smoker`,
      `love:activity:coffee`,
      `love:free:fri_eve`,
    ], "agent_private"));
    expect(loveProfiles(inp).get("m1")).toMatchObject({
      zip: "11222", maxMiles: 10, goal: "long_term",
      dealbreakers: ["smoker"], activities: ["coffee"], free: ["fri_eve"],
    });
  });

  test("career reads work tags while blocking proxies and appearance", () => {
    const input = emptyInput();
    const now = input.now;
    input.members.push(
      baseMember("cand1", { homeCity: "nyc", age: 29, prefs: { romanceOptIn: false, categoriesOptIn: ["professional"], formats: ["one_to_one"] } }),
      baseMember("job1", { homeCity: "nyc", age: 18, state: "open", prefs: { romanceOptIn: false, categoriesOptIn: ["professional"], formats: ["one_to_one"] } }),
    );
    input.facets.push(
      facet("cand1", 0, "fact", "Candidate", [`${T.entity}candidate`, `${T.family}software_engineer`, `${T.seniority}3`, `${T.floor}150`, `${T.mode}remote`, `${T.auth}yes`], "matchable"),
      facet("cand1", 1, "skill", "TypeScript", [`${T.skill}typescript:4`, `${T.seniority}3`], "shareable"),
      facet("cand1", 2, "boundary", "Exclude employer", [`${T.exclude}acme`], "agent_private"),
      facet("cand1", 3, "fact", "Zip proxy", [`${T.proxy}zip:10001`], "agent_private"),
      facet("cand1", 4, "fact", "Dating leak attempt", ["love:goal:casual", "love:zip:10001"], "matchable"),
      appearanceFacet("cand1", { age: 29, ageVerified: true }, { face: 1.5, body: 1.2, overall: 1.4, confidence: 0.9, model: "test" }, now),
      facet("job1", 0, "fact", "Job", [`${T.entity}job`, `${T.company}beta`, T.verified, `${T.family}software_engineer`, `${T.seniority}3`, `${T.pay}140-180`, `${T.mode}remote`, `${T.openings}2`, `${T.must}typescript:3`], "shareable"),
    );
    input.intents.push(
      { id: "i-cand", memberId: "cand1", objective: "Find role", category: "professional", details: SEARCH_INTENT, horizonDays: 30, status: "active", createdAt: now },
      { id: "i-job", memberId: "job1", objective: "Hire: Staff Eng", category: "professional", details: JOB_INTENT, horizonDays: 30, status: "active", createdAt: now },
    );

    const world = new World(input, resolveConfig(CAREER_ENGINE_CONFIG), localEmbed, careerPack);
    const candidate = candidateOf(world, "cand1")!;
    expect(candidate.families).toContain("software_engineer");
    expect(candidate.seniority).toBe(3);
    expect(candidate.floor).toBe(150);
    expect([...candidate.excluded]).toEqual(["acme"]);
    expect(candidate.searching).toBe(true);
    expect(jobOf(world, "job1")).toMatchObject({ verified: true, payMin: 140, payMax: 180, openings: 2 });

    const vector = humanVectorOf(world, "cand1")!;
    expect(vector.capital.aestheticLoveOnly).toBeUndefined();
    expect(vector.capital.economic.confidence).toBe(0);
    expect(vector.capital.cultural.embodied.confidence).toBe(0);
    expect(vector.capital.symbolic.publicityTier.confidence).toBe(0);
    expect(vector.capital.domainRungs.career?.value).toBe(6);
  });

  test("friendship info reader reads travel, energy and availability tags", () => {
    const input = emptyInput();
    input.members.push(baseMember("f1", { homeCity: "nyc" }));
    input.facets.push(facet("f1", 0, "preference", "Friend prefs", [
      "friendship:max_travel:25",
      "friendship:free:fri_eve",
      "friendship:energy:calm",
      "verify:age:pass",
      "verify:liveness:pass",
    ], "matchable"));
    const w = new World(input, resolveConfig({}), localEmbed, friendshipPack);
    const info = friendshipInfo(w).get("f1")!;
    expect(info.tolerance).toBe(25);
    expect(info.energy).toBe("calm");
    expect(info.verified).toBe(true);
    expect(info.standing.length).toBe(1);
  });
});
