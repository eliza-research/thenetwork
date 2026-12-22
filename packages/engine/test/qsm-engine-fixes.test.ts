import { describe, expect, test } from "vitest";
import { DAY } from "@thenetwork/core";
import {
  LOVE_ENGINE_CONFIG, attention, relayItemAsync, runEngine, lovePack,
  type EngineInput,
} from "../src/index.ts";
import { loveWorld } from "../../sim/blocks/love.ts";
import { loveOnboardTags, extractLoveProfile } from "../src/packs/love/extract.ts";
import { LOVE_ONBOARD_QUESTIONS } from "../src/packs/love/onboard.ts";
import { LOVE_ASK_QUESTIONS } from "../src/packs/love/copy.ts";
import { missingFields, loveHardPairCurrent } from "../src/packs/love/rules.ts";
import { LOVE_DEFAULT_OPTIONS } from "../src/packs/love/options.ts";
import { loveProfiles } from "../src/packs/love/profile.ts";

const NOW = Date.UTC(2026, 9, 12, 14);
const COMPS = {
  fit: 0.8, mutualBenefit: 0.8, warmPath: 0, novelty: 0.8, timingFit: 1,
  activationCost: 0, interruptionCost: 0, load: 0, repetition: 0, socialRisk: 0, confidence: 1,
};

function recent(id: string, participants: string[], category: "romance" | "events", createdAt: number) {
  return {
    id, kind: "intro" as const, participants, alternates: [], objective: "meet", category, city: "nyc" as const,
    score: 0.8, components: COMPS, exploration: false, explanations: {}, generator: "test", createdAt,
  };
}

function adultLoveMember(id: string, area?: string, extraTags: string[] = []): {
  member: EngineInput["members"][number];
  facets: EngineInput["facets"];
  presence: EngineInput["presence"];
} {
  return {
    member: {
      id, name: `Member ${id}`, age: 29, homeCity: "nyc" as const, state: "normal",
      joinedAt: NOW - 30 * DAY, unansweredProactive: 0,
      prefs: { categoriesOptIn: ["romance", "social", "events", "hobby"], quietHours: [22, 8], romanceOptIn: true, formats: ["one_to_one", "small_group"], maxTravelMinutes: 45, onlyWhenAsked: false },
    },
    facets: [
      { id: `${id}-f1`, memberId: id, kind: "preference", value: "woman seeking men", tags: ["romance:is:woman", "romance:seeks:man", "romance:age:25-38", "love:scope:radius:10", "love:max_miles:10", "love:goal:long_term", "love:politics:moderate", "verify:age:pass", "verify:liveness:pass", ...extraTags], scope: "agent_private", confidence: 1, provenance: "said" },
    ],
    presence: [{ memberId: id, city: "nyc" as const, type: "home", areas: area ? [area] : [] }],
  };
}

describe("QSM ported engine fixes", () => {
  test("SD-209: missingFields asks love_location when member gave a radius without zip or neighborhood", () => {
    const { member, facets, presence } = adultLoveMember("rae");
    const profiles = loveProfiles({ now: NOW, members: [member], facets, intents: [], presence, edges: [], recentProposals: [] });
    const fields = missingFields(profiles.get("rae")!, LOVE_DEFAULT_OPTIONS);
    expect(fields).toContain("location");
    expect(LOVE_ONBOARD_QUESTIONS.love_location?.text).toBe(LOVE_ASK_QUESTIONS.love_location);
  });

  test("SD-209: a repeat zip question left unanswered for a week uses the silent fallback", () => {
    const ana = adultLoveMember("ana", undefined, ["love:zip:99999"]);
    const ben = adultLoveMember("ben", undefined, ["love:zip:10003"]);
    ben.facets[0]!.tags = ["romance:is:man", "romance:seeks:woman", "romance:age:25-38", "love:scope:radius:10", "love:max_miles:10", "love:zip:10003", "love:goal:long_term", "love:politics:moderate", "verify:age:pass", "verify:liveness:pass"];
    const input: EngineInput = {
      now: NOW,
      members: [ana.member, ben.member],
      facets: [...ana.facets, ...ben.facets],
      intents: [],
      presence: [...ana.presence, ...ben.presence],
      edges: [],
      recentProposals: [],
      recentAsks: [
        { memberId: "ana", reason: "love_zip", at: NOW - 15 * DAY, answeredAt: NOW - 14 * DAY },
        { memberId: "ana", reason: "love_zip", at: NOW - 8 * DAY },
      ],
    };
    const profile = loveProfiles(input).get("ana")!;
    expect(profile.zipUnknown).toBe(true);
    expect(profile.silentAsks).toContain("zip");
    expect(missingFields(profile, LOVE_DEFAULT_OPTIONS)).not.toContain("zip");
    expect(loveHardPairCurrent(input, ["ana", "ben"], "nyc", LOVE_DEFAULT_OPTIONS)).toBe(true);
  });

  test("SD-207: loveAssign respects each member's interruption budget", async () => {
    const base = loveWorld(1, { perCity: 20, minorShare: 0 });
    const baseline = await runEngine(base, { ...LOVE_ENGINE_CONFIG, seed: 1, budgets: { ...LOVE_ENGINE_CONFIG.budgets, normal: { limit: 2, periodDays: 7 } } }, { pack: lovePack });
    expect(baseline.proposals.length).toBeGreaterThan(0);
    const target = baseline.proposals[0]!.participants[0]!;
    const limitedInput: EngineInput = {
      ...base,
      recentProposals: [
        ...base.recentProposals,
        recent("p1", [target, "x1"], "romance", base.now - DAY),
      ],
    };
    const exhaust = await runEngine(limitedInput, { ...LOVE_ENGINE_CONFIG, seed: 1, budgets: { ...LOVE_ENGINE_CONFIG.budgets, normal: { limit: 1, periodDays: 7 } } }, { pack: lovePack });
    expect(exhaust.proposals.some(p => p.participants.includes(target))).toBe(false);
  });

  test("SD-061: loveOnboardTags always includes love:dealbreaker: in replaces when dealbreaker is retracted", () => {
    let ob = extractLoveProfile(["no smokers please"], undefined, { market: "nyc" });
    expect(ob.dealbreakers.map(d => d.value)).toEqual(["smoker"]);
    expect(loveOnboardTags(ob).tags.some(t => t.tag === "love:dealbreaker:smoker")).toBe(true);

    ob = extractLoveProfile(["smoking is fine actually"], ob, { market: "nyc" });
    expect(ob.dealbreakers).toEqual([]);
    const after = loveOnboardTags(ob);
    expect(after.tags.some(t => t.tag.startsWith("love:dealbreaker:"))).toBe(false);
    expect(after.replaces).toContain("love:dealbreaker:");
  });

  test("cancelling every free slot still replaces the old love:free: tags", () => {
    let ob = extractLoveProfile(["free weekends"], undefined, { market: "nyc" });
    expect(ob.free.length).toBeGreaterThan(0);
    expect(loveOnboardTags(ob).tags.some(t => t.tag.startsWith("love:free:"))).toBe(true);

    ob = extractLoveProfile(["I work weekends"], ob, { market: "nyc" });
    expect(ob.free).toEqual([]);
    const after = loveOnboardTags(ob);
    expect(after.tags.some(t => t.tag.startsWith("love:free:"))).toBe(false);
    expect(after.replaces).toContain("love:free:");
  });

  test("correcting orientation or identity clears the stale seeks/trans tags", () => {
    let ob = extractLoveProfile(["I'm a straight woman"], undefined, { market: "nyc" });
    expect(loveOnboardTags(ob).tags.some(t => t.tag === "romance:seeks:man")).toBe(true);
    ob = extractLoveProfile(["actually I'm bi"], ob, { market: "nyc" });
    expect(ob.seeks).toBeUndefined();
    const afterBi = loveOnboardTags(ob);
    expect(afterBi.tags.some(t => t.tag.startsWith("romance:seeks:"))).toBe(false);
    expect(afterBi.replaces).toContain("romance:seeks:");

    let ob2 = extractLoveProfile(["I'm a trans woman"], undefined, { market: "nyc" });
    expect(loveOnboardTags(ob2).tags.some(t => t.tag === "romance:trans:yes")).toBe(true);
    ob2 = extractLoveProfile(["actually I'm genderqueer"], ob2, { market: "nyc" });
    const afterGq = loveOnboardTags(ob2);
    expect(afterGq.tags.some(t => t.tag.startsWith("romance:trans:"))).toBe(false);
    expect(afterGq.replaces).toContain("romance:trans:");
  });

  test("SD-063: recordProbeAnswer ends a 1-participant probe flow at revealed on yes", () => {
    const flow = attention.startProbeFlow({ id: "growth-1", participants: ["a"], roles: { a: "guest" } });
    const next = attention.recordProbeAnswer(flow, "a", true);
    expect(next.stage).toBe("revealed");
  });

  test("SD-064: relayItemAsync blocks (never holds) and marks ageSignal when classifier returns minor_signal", async () => {
    const res = await relayItemAsync(
      { id: "item-minor", from: "a", to: "b", kind: "text", text: "meet at the park after class", at: NOW },
      {
        now: NOW,
        opportunity: { id: "m1", app: "friendship", participants: ["a", "b"], acceptedBy: ["a", "b"], status: "mutual" },
        sender: { id: "a", firstName: "Ari", age: 25, optedOut: false, held: false },
        recipient: { id: "b", firstName: "Bo", age: 27, optedOut: false, held: false },
        blocked: false,
        recentTexts: [],
      },
      { hook: async () => ({ flags: ["minor_signal"], source: "clef" }) },
    );
    expect(res.decision).toBe("block");
    expect(res.record.ageSignal).toBe(true);
    expect(res.reasons).toContain("clef:minor_signal");
  });
});
