// spec/mutualOpenness.md, "Story: Meet only people who are open to me"
// spec/mutualOpenness.md, "Story: Choose who I make friends with"
// spec/cofounderIntent.md, "Story: Meet a cofounder as an equal"
import { DAY, type Facet, type Intent, type Member } from "@thenetwork/core";
import { describe, expect, it } from "vitest";
import { cofounderIntentDetails, cofounderIntentObjective } from "../../core/src/generated/cofounderIntent.ts";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { runEngine } from "../src/engine.ts";
import { pairReason } from "../src/filters.ts";
import { eligiblePair } from "../src/match/pair.ts";
import { FT, friendshipPack, VERIFY_PASS } from "../src/packs/friendship/index.ts";
import { CAREER_ENGINE_CONFIG, careerPack } from "../src/packs/career/index.ts";
import { emptyOnboarding, extractLoveProfile, lovePack, LOVE_ENGINE_DEFAULTS, loveOnboardTags } from "../src/packs/love/index.ts";
import { nextOnboardingPrompt } from "../src/packs/love/onboard.ts";
import { loveFactsOf } from "../src/packs/love/profile.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";
import type { EngineInput } from "../src/types.ts";
import { World } from "../src/world.ts";

function dater(input: EngineInput, id: string, tags: string[]): void {
  input.members.push(baseMember(id, { homeCity: "nyc", prefs: { romanceOptIn: true, categoriesOptIn: ["romance"] } }));
  input.facets.push(facet(id, 0, "preference", "Private dating preferences", [...tags, "romance:age:18-65", "love:zip:11222", "love:max_miles:10"], "agent_private"));
}

const DATERS: Record<string, string[]> = {
  straightMan: ["romance:is:man", "romance:seeks:woman"],
  straightManOpen: ["romance:is:man", "romance:seeks:woman", "romance:open_trans:open"],
  straightManDeclined: ["romance:is:man", "romance:seeks:woman", "romance:open_trans:declined"],
  cisWoman: ["romance:is:woman", "romance:seeks:man", "romance:trans:no"],
  transWoman: ["romance:is:woman", "romance:seeks:man", "romance:trans:yes", "romance:open_trans:open"],
  transWomanT4T: ["romance:is:woman", "romance:seeks:man", "romance:seeks:woman", "romance:trans:yes", "romance:open_trans:only"],
  transManT4T: ["romance:is:man", "romance:seeks:woman", "romance:trans:yes", "romance:open_trans:only"],
  biWoman: ["romance:is:woman", "romance:seeks:man", "romance:seeks:woman", "romance:seeks:nonbinary"],
  nonbinaryShownToMen: ["romance:is:nonbinary", "romance:seeks:man", "romance:shown_to:man"],
  nonbinary: ["romance:is:nonbinary", "romance:seeks:man"],
  gayMan: ["romance:is:man", "romance:seeks:man"],
  noGender: ["romance:seeks:woman"],
};

describe("Date mutual openness", () => {
  const input = emptyInput();
  for (const [id, tags] of Object.entries(DATERS)) dater(input, id, tags);
  const w = new World(input, LOVE_ENGINE_DEFAULTS, localEmbed, lovePack);
  const open = (a: string, b: string) => pairReason(w, a, b, "romance", "Love") !== "orientation_mismatch";

  it.each([
    ["straightMan", "cisWoman", true],
    ["straightMan", "transWoman", false],
    ["straightManDeclined", "transWoman", false],
    ["straightManOpen", "transWoman", true],
    ["transManT4T", "cisWoman", false],
    ["transManT4T", "transWoman", true],
    ["transManT4T", "transWomanT4T", true],
    ["straightMan", "biWoman", true],
    ["straightMan", "nonbinary", false],
    ["straightMan", "nonbinaryShownToMen", false],
    ["noGender", "cisWoman", false],
    ["biWoman", "nonbinaryShownToMen", false],
    ["gayMan", "nonbinaryShownToMen", true],
    ["gayMan", "nonbinary", false],
  ] as const)("%s and %s: open %s, both ways", (a, b, expected) => {
    expect(open(a, b)).toBe(expected);
    expect(open(b, a)).toBe(expected);
  });

  it("reads an unknown gender, trans or openness tag as not stated", () => {
    expect(loveFactsOf(["romance:is:robot", "romance:seeks:robot", "romance:seeks:man", "romance:trans:maybe", "romance:open_trans:sometimes"]))
      .toEqual({ is: undefined, seeks: ["man"], trans: undefined, transOpenness: undefined, shownTo: [] });
  });

  it("the Lovesegment never refuses a pair the pair rules admit", () => {
    const ids = Object.keys(DATERS);
    let admitted = 0;
    for (const a of ids) for (const b of ids) {
      if (a === b) continue;
      const pa = w.match.profileIn(a, "Love"), pb = w.match.profileIn(b, "Love");
      if (!pa || !pb || pairReason(w, a, b, "romance", "Love") !== null) continue;
      admitted++;
      expect(eligiblePair(w, pa, pb)).not.toBe("segment_unreachable");
    }
    expect(admitted).toBeGreaterThan(4);
  });
});

describe("Date onboarding never infers who a member seeks", () => {
  it("asks a stated bi member plainly instead of defaulting, and reads a stated exclusion", () => {
    const bi = extractLoveProfile(["I'm a woman, bi", "idk tbh", "depends lol"], { ...emptyOnboarding(), askCounts: { love_seeks: 2 } });
    expect(bi.seeks).toBeUndefined();
    expect(nextOnboardingPrompt({ ...bi, age: { value: 30, confidence: 1, evidence: bi.gender!.evidence, source: "rules" } })?.reason).toBe("love_seeks_genders");
    const p = extractLoveProfile(["i'm a guy looking for women but not trans women"]);
    expect(p.seeks?.value).toEqual(["woman"]);
    const tags = loveOnboardTags(p).tags;
    expect(tags.find(t => t.tag === "romance:open_trans:not_open")?.scope).toBe("agent_private");
  });

  it("reads stated orientation from plain person wording", () => {
    const orientTag = (text: string) => loveOnboardTags(extractLoveProfile([text])).tags.find(t => t.tag.startsWith("love:orientation:"))?.tag;
    expect(orientTag("I'm openly gay")).toBe("love:orientation:gay");
    expect(orientTag("I'm proudly gay")).toBe("love:orientation:gay");
    expect(orientTag("I'm openly bisexual")).toBe("love:orientation:bisexual");
    expect(orientTag("I'm openly queer")).toBe("love:orientation:queer");
    expect(orientTag("I'm openly lesbian")).toBe("love:orientation:lesbian");
    expect(orientTag("I'm openly pansexual")).toBe("love:orientation:pansexual");
    expect(orientTag("I'm an asexual person")).toBe("love:orientation:asexual");
    expect(orientTag("I'm openly a gay person")).toBe("love:orientation:gay");
    expect(orientTag("I'm an openly gay person")).toBe("love:orientation:gay");
    expect(orientTag("I'm gay-friendly")).toBeUndefined();
    expect(orientTag("my friend is gay")).toBeUndefined();
    expect(orientTag("I'm not gay")).toBeUndefined();
    expect(orientTag("I'm an ace pilot")).toBeUndefined();
    expect(orientTag("I'm an ace student")).toBeUndefined();
    expect(orientTag("I'm an ace at chess")).toBeUndefined();
    expect(orientTag("I'm openly an ace pilot")).toBeUndefined();
  });

  it("reads a stated gender only when the gender word ends the phrase", () => {
    const genderTag = (text: string) => loveOnboardTags(extractLoveProfile([text])).tags.find(t => t.tag.startsWith("romance:is:"))?.tag;
    expect(genderTag("I'm a girl dad looking for women")).toBeUndefined();
    expect(genderTag("I'm a boy mom, 34, looking for a man")).toBeUndefined();
    expect(genderTag("I'm a girl-dad")).toBeUndefined();
    expect(genderTag("I'm a girl scout dad")).toBeUndefined();
    expect(genderTag("I'm a boy band fan")).toBeUndefined();
    expect(genderTag("I'm a boy soccer coach")).toBeUndefined();
    expect(genderTag("I'm a female engineer looking for men")).toBe("romance:is:woman");
    expect(genderTag("I'm a male nurse")).toBe("romance:is:man");
    expect(genderTag("I'm a woman looking for men")).toBe("romance:is:woman");
    expect(genderTag("I'm a gay man living in Bushwick")).toBe("romance:is:man");
    expect(genderTag("I'm a mom to two boys")).toBe("romance:is:woman");
    expect(genderTag("I'm a woman, mother of two")).toBe("romance:is:woman");
    expect(genderTag("I'm a man")).toBe("romance:is:man");
  });

  it("reads stated trans status from plain person wording", () => {
    const transTag = (text: string) => loveOnboardTags(extractLoveProfile([text])).tags.find(t => t.tag.startsWith("romance:trans:"))?.tag;
    expect(transTag("I'm a trans person")).toBe("romance:trans:yes");
    expect(transTag("I'm openly trans")).toBe("romance:trans:yes");
    expect(transTag("I'm openly a trans person")).toBe("romance:trans:yes");
    expect(transTag("I'm an openly trans person")).toBe("romance:trans:yes");
    expect(transTag("I'm a cis person")).toBe("romance:trans:no");
    expect(transTag("I'm proudly a cis person")).toBe("romance:trans:no");
    expect(transTag("I'm a trans human")).toBe("romance:trans:yes");
    expect(transTag("I'm open to trans people")).toBeUndefined();
    expect(transTag("I'm not trans")).toBeUndefined();
    expect(transTag("I'm a transhuman")).toBeUndefined();
    expect(transTag("I'm a trans person's partner")).toBeUndefined();
    expect(transTag("I'm a cis person's partner")).toBeUndefined();
    expect(transTag("I'm a trans human's partner")).toBeUndefined();
  });

  it.each([
    ["No preference", true],
    ["It doesn't matter", true],
    ["Honestly, it doesn't matter", true],
    ["I have no preference", true],
    ["I don't have a preference", true],
    ["No pref", true],
    ["I don't mind", true],
    ["It does matter", false],
    ["I don't mind, but only cis", false],
  ] as const)("answers %j to the trans question: open to a trans woman %s", (answer, expected) => {
    const p = extractLoveProfile([{ text: "I'm a guy looking for women" }, { text: answer, asked: "transOpenness" }]);
    const input = emptyInput();
    dater(input, "answerer", loveOnboardTags(p).tags.map(t => t.tag));
    dater(input, "transWoman", DATERS.transWoman!);
    const w = new World(input, LOVE_ENGINE_DEFAULTS, localEmbed, lovePack);
    expect(pairReason(w, "answerer", "transWoman", "romance", "Love") !== "orientation_mismatch").toBe(expected);
  });
});

describe("Friend openness", () => {
  function friend(input: EngineInput, id: string, tags: string[]): void {
    input.members.push(baseMember(id, { homeCity: "nyc", apps: ["friendship"], prefs: { categoriesOptIn: ["social", "hobby"] } }));
    input.presence.push({ memberId: id, city: "nyc", type: "home", areas: ["williamsburg"] });
    input.facets.push(facet(id, 0, "fact", "Verified", [`${FT.liveness}${VERIFY_PASS}`, `${FT.age}${VERIFY_PASS}`], "agent_private"));
    if (tags.length) input.facets.push(facet(id, 1, "preference", "Friendship openness", tags, "agent_private"));
  }
  const input = emptyInput();
  friend(input, "womanOnlyWomen", [`${FT.gender}woman`, `${FT.openGender}women`]);
  friend(input, "woman", [`${FT.gender}woman`]);
  friend(input, "man", [`${FT.gender}man`]);
  friend(input, "unstated", []);
  const w = new World(input, resolveConfig({ seed: 1 }), localEmbed, friendshipPack);
  const reason = (a: string, b: string) => pairReason(w, a, b, "social", "Friend");

  it.each([
    ["womanOnlyWomen", "woman", true],
    ["womanOnlyWomen", "man", false],
    ["womanOnlyWomen", "unstated", false],
    ["man", "unstated", true],
  ] as const)("%s and %s: open %s, both ways", (a, b, expected) => {
    for (const [x, y] of [[a, b], [b, a]]) expect(reason(x, y) === "friend_openness").toBe(!expected);
  });

  it("the Friend segment never refuses a pair the pair rules admit", () => {
    for (const a of ["womanOnlyWomen", "woman", "man", "unstated"]) for (const b of ["womanOnlyWomen", "woman", "man", "unstated"]) {
      if (a === b || reason(a, b) !== null) continue;
      expect(eligiblePair(w, w.match.profileIn(a, "Friend")!, w.match.profileIn(b, "Friend")!)).not.toBe("segment_unreachable");
    }
  });
});

describe("Cofounders as equals", () => {
  const now = Date.UTC(2026, 10, 16, 16);
  const adult = (id: string): Member => ({
    id, name: id, age: 28, joinedAt: now - 7 * DAY, state: "normal", homeCity: "nyc", unansweredProactive: 0, apps: ["career"],
    prefs: { categoriesOptIn: ["professional"], romanceOptIn: false, formats: ["one_to_one"], quietHours: [22, 8], maxTravelMinutes: 30, onlyWhenAsked: false },
  });
  const work = (id: string, tags: string[], kind: Facet["kind"] = "fact"): Facet => ({ id: `${id}:${tags[0]}`, memberId: id, app: "career", kind, value: tags[0]!, tags, scope: "matchable", provenance: "said", confidence: 1, confirmedByMember: true });
  const goal = (memberId: string): Intent => ({ id: `${memberId}-goal`, memberId, app: "career", objective: cofounderIntentObjective, details: cofounderIntentDetails, category: "professional", horizonDays: 60, status: "active", createdAt: now - DAY });
  const input = (ari: string[], ren: string[]): EngineInput => ({
    now, members: [adult("ari"), adult("ren")], intents: [goal("ari"), goal("ren")],
    facets: [work("ari", ["design"], "skill"), work("ren", ["fundraising"], "skill"), ...(ari.length ? [work("ari", ari)] : []), ...(ren.length ? [work("ren", ren)] : [])],
    presence: [], edges: [], recentProposals: [], events: [],
  });
  const proposals = async (ari: string[], ren: string[]) => (await runEngine(input(ari, ren), CAREER_ENGINE_CONFIG, { pack: careerPack })).proposals;

  it("proposes complementary roles as peers", async () => {
    const p = await proposals(["cofounder:role:technical", "cofounder:must:role", "cofounder:commitment:full_time_now"], ["cofounder:role:business", "cofounder:commitment:full_time_now"]);
    expect(p).toHaveLength(1);
    expect(p[0]).toMatchObject({ lane: "Cofounder", roles: { ari: "peer", ren: "peer" } });
  });

  it.each([
    ["the same role against a role must-have", ["cofounder:role:technical", "cofounder:must:role"], ["cofounder:role:technical"]],
    ["an unstated role against a role must-have", ["cofounder:role:business", "cofounder:must:role"], []],
    ["a different commitment against a commitment must-have", ["cofounder:commitment:full_time_now", "cofounder:must:commitment"], ["cofounder:commitment:part_time"]],
  ] as const)("refuses %s", async (_what, ari, ren) => {
    expect(await proposals([...ari], [...ren])).toEqual([]);
  });
});

describe("a stated gender followed by dating", () => {
  const prior = extractLoveProfile(["I'm 30"]);
  it.each([
    ["I'm a woman dating men", undefined, "woman"],
    ["IM A GUY DATING WOMEN", undefined, "man"],
    ["I’m non-binary dating men", undefined, "nonbinary"],
    ["I'm a woman, dating men", undefined, "woman"],
    ["Woman dating men", undefined, "woman"],
    ["A woman dating men", "gender", "woman"],
    ["im a guy datin women", undefined, "man"],
    ["Woman dating a man", undefined, "woman"],
    ["A woman dating a man", "gender", "woman"],
    ["Woman dating older men", undefined, "woman"],
    ["Guy dating trans women", undefined, "man"],
  ] as const)("reads %j (asked %j)", (text, asked, gender) => {
    const p = extractLoveProfile([{ text, asked }], prior);
    expect(loveOnboardTags(p).tags.find(t => t.tag.startsWith("romance:is:"))?.tag).toBe("romance:is:" + gender);
    expect(nextOnboardingPrompt(p)?.reason).toBe("love_age_range");
  });
  it.each(["Woman dating", "woman dating."])("reads %j and asks who next, not the gender", text => {
    const p = extractLoveProfile([text], prior);
    expect(p.gender?.value).toBe("woman");
    expect(nextOnboardingPrompt(p)?.reason).toBe("love_seeks");
  });
  it.each(["I'm a woman-dating man", "I'm a girl scout dad", "I'm a boy-mom", "she's a woman dating men", "my sister is a woman dating men",
    "I'm not a woman dating men", "he's a guy dating women", "Man dating apps suck", "Woman dated men for years",
    "Woman dating apps are the worst", "Woman dating a lot lately", "Guy dating is hard", "Woman dating the wrong men"])("reads no gender from %j", text => {
    expect(extractLoveProfile([text], prior).gender).toBeUndefined();
  });
});
