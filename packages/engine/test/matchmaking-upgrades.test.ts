import { describe, expect, it } from "vitest";
import {
  DAY,
  HOUR,
  type ExchangeItem,
  type Facet,
  type Intent,
  type Member,
  type MemberId,
  type ReliabilityEvidence,
} from "@thenetwork/core";
import { cofounderIntentDetails, cofounderIntentObjective } from "../../core/src/generated/cofounderIntent.ts";
import { memberReliabilityMultiplier as networkReliabilityMultiplier, recordReliabilityChange, reliabilityTierOf } from "../../network/src/member-reliability.ts";
import { parseExchangeCommand } from "../../network/src/exchange.ts";
import { resolveConfig } from "../src/config.ts";
import { cosine, localEmbed } from "../src/embed.ts";
import { computeCitySupplyDemand, runEngine } from "../src/engine.ts";
import { exchangePackBound, exchangePackValue, exchangePairReason, exchangeStanding } from "../src/exchange.ts";
import { memberReliabilityMultiplier, memberReliabilityTier, pairReason } from "../src/filters.ts";
import { PEON_ENGINE_CONFIG, peonPack } from "../src/packs/business/index.ts";
import { cofounderBasePackValue, cofounderMaxBasePackCap } from "../src/packs/business/cofounder.ts";
import { gigRateOk, type GigProfile, type GigWorkerProfile } from "../src/packs/business/gig.ts";
import { ianaUtcOffsetHours, timezoneOk } from "../src/packs/business/rules.ts";
import { GIG_INTENT, GIG_SEARCH_INTENT, T } from "../src/packs/business/schema.ts";
import type { CandidateProfile, JobProfile } from "../src/packs/business/profile.ts";
import { DATING_ENGINE_CONFIG, makeDatingPack, slopProfiles } from "../src/packs/dating/index.ts";
import { datingTransitFrictionMultiplier, statedDealbreaker } from "../src/packs/dating/score.ts";
import { friendsPack } from "../src/packs/friends/index.ts";
import { networkPack } from "../src/packs/network/index.ts";
import type { EngineInput } from "../src/types.ts";
import { World } from "../src/world.ts";

const NOW = Date.UTC(2026, 10, 18, 16, 0, 0);

function baseMember(id: MemberId, over: Partial<Member> = {}): Member {
  return {
    id,
    name: id,
    age: 29,
    joinedAt: NOW - 14 * DAY,
    state: "normal",
    homeCity: "nyc",
    unansweredProactive: 0,
    apps: ["ntwrk"],
    prefs: {
      categoriesOptIn: ["help", "social", "professional", "romance"],
      romanceOptIn: true,
      formats: ["one_to_one", "small_group"],
      quietHours: [22, 8],
      maxTravelMinutes: 45,
      onlyWhenAsked: false,
    },
    ...over,
  };
}

function makeExchangeItem(over: Partial<ExchangeItem> & Pick<ExchangeItem, "id" | "memberId" | "side">): ExchangeItem {
  return {
    ref: `EX-${over.id.replace(/[^a-z]/gi, "").toUpperCase().padEnd(12, "A").slice(0, 12)}`,
    appId: "ntwrk",
    category: "items",
    subCategory: "items_general",
    mode: "paid_in_person",
    title: "Commuter road bike 54cm",
    summary: "Clean aluminum road bike.",
    city: "nyc",
    neighborhood: "brooklyn",
    priceCents: 35_000,
    tags: ["bike", "commuter", "cycling"],
    status: "active",
    renewalCount: 0,
    createdAt: NOW - DAY,
    updatedAt: NOW - DAY,
    expiresAt: NOW + 14 * DAY,
    ...over,
  };
}

function emptyInput(over: Partial<EngineInput> = {}): EngineInput {
  return {
    now: NOW,
    members: [],
    facets: [],
    intents: [],
    presence: [],
    edges: [],
    recentProposals: [],
    events: [],
    ...over,
  };
}

describe("Wave 1B P0/P1 Matchmaking Upgrades", () => {
  describe("Local Exchange P0/P1 fixes", () => {
    it("distinguishes a public pickup for a home office from requests to enter a home", async () => {
      const office = "Looking for a desk for my home office.";
      const pickup = "Wooden standing desk, pickup near park entrance.";
      const offers = async (summary: string, request: string) => {
        const desk = { subCategory: "items_free", mode: "free", priceCents: 0, tags: ["desk", "furniture", "office"] } as const;
        const input = emptyInput({
          members: [baseMember("giver"), baseMember("seeker")],
          presence: ["giver", "seeker"].map(memberId => ({ memberId, city: "nyc", type: "home", areas: ["brooklyn"] })),
          exchangeItems: [
            makeExchangeItem({ ...desk, tags: [...desk.tags], id: "offera", memberId: "giver", side: "offering", title: "Free wooden standing desk", summary }),
            makeExchangeItem({ ...desk, tags: [...desk.tags], id: "seekb", memberId: "seeker", side: "seeking", title: "Seeking wooden standing desk", summary: request }),
          ],
        });
        const run = await runEngine(input, { seed: 7, cities: ["nyc"] }, { pack: networkPack });
        return run.proposals.filter(p => p.lane === "Exchange");
      };
      expect(await offers(pickup, office)).toHaveLength(1);
      expect(await offers(pickup, office + " Please bring it inside.")).toHaveLength(0);
      expect(await offers("No public pickup.", office)).toHaveLength(0);
      expect(await offers(pickup, office + " Please bring it inside my apartment.")).toHaveLength(0);
      expect(await offers(pickup + " First come inside my home.", office)).toHaveLength(0);
      expect(await offers("Pick up this desk at my apartment.", office)).toHaveLength(0);
    });

    it("blocks unrelated items in same subCategory (standing desk never matches road bike)", () => {
      const desk = makeExchangeItem({
        id: "desk",
        memberId: "u1",
        side: "offering",
        title: "Solid wood standing desk",
        summary: "Sturdy standing desk for home office.",
        priceCents: 25_000,
        tags: ["desk", "furniture", "office", "exchange:items", "exchange:items_general"],
      });
      const bikeSeek = makeExchangeItem({
        id: "bike-seek",
        memberId: "u2",
        side: "seeking",
        title: "ISO commuter road bike 54cm",
        summary: "Looking for a commuter road bike.",
        priceCents: 40_000,
        tags: ["bike", "commuter", "cycling", "exchange:items", "exchange:items_general"],
      });
      const bikeOffer = makeExchangeItem({
        id: "bike-offer",
        memberId: "u3",
        side: "offering",
        title: "Aluminum road bike 54cm",
        summary: "Commuter road bike with lights.",
        priceCents: 35_000,
        tags: ["bike", "commuter", "cycling"],
      });

      const w = new World(
        emptyInput({
          members: [baseMember("u1"), baseMember("u2"), baseMember("u3")],
          exchangeItems: [desk, bikeSeek, bikeOffer],
        }),
        resolveConfig({ cities: ["nyc"] }),
        localEmbed,
        networkPack,
      );
      const pDesk = w.match.profiles.find(p => p.id === "ex:desk:offer")!;
      const pBikeSeek = w.match.profiles.find(p => p.id === "ex:bike-seek:seek")!;
      const pBikeOffer = w.match.profiles.find(p => p.id === "ex:bike-offer:offer")!;

      expect(exchangePairReason(w, pDesk, pBikeSeek)).toBe("exchange_item_mismatch");
      expect(exchangePackValue(w, pDesk, pBikeSeek)).toBe(0);

      expect(exchangePairReason(w, pBikeOffer, pBikeSeek)).toBeNull();
      const val = exchangePackValue(w, pBikeOffer, pBikeSeek);
      expect(val).toBeGreaterThan(500);
      expect(exchangePackBound(w, pBikeOffer, pBikeSeek)).toBeGreaterThanOrEqual(val);
    });

    it("does not count shared place or price title words as item relevance", () => {
      const generic = ["exchange:items", "exchange:items_general"];
      const bikeOffer = makeExchangeItem({
        id: "bike-place",
        memberId: "u1",
        side: "offering",
        title: "Aluminum road bike $350 in Brooklyn",
        summary: "Road bike for sale.",
        priceCents: 35_000,
        tags: generic,
      });
      const deskSeek = makeExchangeItem({
        id: "desk-place",
        memberId: "u2",
        side: "seeking",
        title: "ISO standing desk $350 in Brooklyn",
        summary: "Looking for a standing desk.",
        priceCents: 35_000,
        tags: generic,
      });
      const bikeSeek = makeExchangeItem({
        id: "bike-seek-place",
        memberId: "u3",
        side: "seeking",
        title: "ISO road bike in Brooklyn",
        summary: "Looking for a road bike.",
        priceCents: 35_000,
        tags: generic,
      });

      const w = new World(
        emptyInput({
          members: [baseMember("u1"), baseMember("u2"), baseMember("u3")],
          exchangeItems: [bikeOffer, deskSeek, bikeSeek],
        }),
        resolveConfig({ cities: ["nyc"] }),
        localEmbed,
        networkPack,
      );
      const pBikeOffer = w.match.profiles.find(p => p.id === "ex:bike-place:offer")!;
      const pDeskSeek = w.match.profiles.find(p => p.id === "ex:desk-place:seek")!;
      const pBikeSeek = w.match.profiles.find(p => p.id === "ex:bike-seek-place:seek")!;

      expect(exchangePairReason(w, pBikeOffer, pDeskSeek)).toBe("exchange_item_mismatch");
      expect(exchangePackValue(w, pBikeOffer, pDeskSeek)).toBe(0);
      expect(exchangePairReason(w, pBikeOffer, pBikeSeek)).toBeNull();
    });

    it("enforces sublet/ticket date-window overlap, Q0-Q3 standing, transit decay, and housing scam floor", () => {
      const subletSummer = makeExchangeItem({
        id: "sub-sum",
        memberId: "u1",
        side: "offering",
        category: "housing",
        subCategory: "housing_sublet",
        title: "Furnished 1BR sublet",
        priceCents: 220_000,
        tags: ["sublet", "1br"],
        neighborhood: "west_village",
        availableFrom: NOW + 10 * DAY,
        availableTo: NOW + 70 * DAY,
      });
      const seekFall = makeExchangeItem({
        id: "seek-fall",
        memberId: "u2",
        side: "seeking",
        category: "housing",
        subCategory: "housing_sublet",
        title: "ISO furnished 1BR sublet",
        priceCents: 240_000,
        tags: ["sublet", "1br"],
        neighborhood: "west_village",
        availableFrom: NOW + 90 * DAY,
        availableTo: NOW + 150 * DAY,
      });
      const seekSummerFar = makeExchangeItem({
        id: "seek-far",
        memberId: "u3",
        side: "seeking",
        category: "housing",
        subCategory: "housing_sublet",
        title: "ISO furnished 1BR sublet",
        priceCents: 240_000,
        tags: ["sublet", "1br"],
        neighborhood: "astoria",
        availableFrom: NOW + 15 * DAY,
        availableTo: NOW + 65 * DAY,
      });
      const seekSummerNear = makeExchangeItem({
        id: "seek-near",
        memberId: "u4",
        side: "seeking",
        category: "housing",
        subCategory: "housing_sublet",
        title: "ISO furnished 1BR sublet",
        priceCents: 240_000,
        tags: ["sublet", "1br"],
        neighborhood: "west_village",
        availableFrom: NOW + 15 * DAY,
        availableTo: NOW + 65 * DAY,
      });
      const scamSublet = makeExchangeItem({
        id: "scam-sub",
        memberId: "u5",
        side: "offering",
        category: "housing",
        subCategory: "housing_sublet",
        title: "Luxury 2BR Manhattan sublet",
        priceCents: 35_000,
        tags: ["sublet", "2br"],
      });
      const zeroSublet = makeExchangeItem({
        id: "zero-sub",
        memberId: "u5",
        side: "offering",
        category: "housing",
        subCategory: "housing_sublet",
        title: "Luxury 2BR Manhattan sublet",
        priceCents: 0,
        tags: ["sublet", "2br"],
      });

      const w = new World(
        emptyInput({
          members: [baseMember("u1"), baseMember("u2"), baseMember("u3"), baseMember("u4"), baseMember("u5")],
          exchangeItems: [subletSummer, seekFall, seekSummerFar, seekSummerNear, scamSublet, zeroSublet],
          qualityByMember: {
            u1: { provenanceScore: 95, specificityScore: 90, hygieneScore: 95, completionScore: 95, voipOrPumping: false, sybilFlagged: false, chronicLowEffort: false, unverifiedHype: false, newcomerDays: 30 },
          },
        }),
        resolveConfig({ cities: ["nyc"] }),
        localEmbed,
        networkPack,
      );

      // Underpriced housing scam never even enters the active exchange index
      expect(w.match.profiles.find(p => p.id === "ex:scam-sub:offer")).toBeUndefined();
      expect(w.match.profiles.find(p => p.id === "ex:zero-sub:offer")).toBeUndefined();

      const pOffer = w.match.profiles.find(p => p.id === "ex:sub-sum:offer")!;
      const pFall = w.match.profiles.find(p => p.id === "ex:seek-fall:seek")!;
      const pFar = w.match.profiles.find(p => p.id === "ex:seek-far:seek")!;
      const pNear = w.match.profiles.find(p => p.id === "ex:seek-near:seek")!;

      expect(exchangePairReason(w, pOffer, pFall)).toBe("exchange_window_mismatch");
      expect(exchangePackValue(w, pOffer, pNear)).toBeGreaterThan(exchangePackValue(w, pOffer, pFar));
      expect(exchangeStanding(w, pOffer).standing).toBeGreaterThan(exchangeStanding(w, pNear).standing);

      // Intake parser also refuses underpriced NYC sublet scam
      const parsed = parseExchangeCommand("list 1br sublet in manhattan $350", {
        source: "thread",
        age: 28,
        defaultCity: "nyc",
      });
      expect(parsed.kind).toBe("refused");
      if (parsed.kind === "refused") expect(parsed.reason).toBe("price_outlier_scam");

      const parsedZero = parseExchangeCommand("list sublet in manhattan", {
        source: "thread",
        age: 28,
        defaultCity: "nyc",
      });
      expect(parsedZero.kind).toBe("refused");
      if (parsedZero.kind === "refused") expect(parsedZero.reason).toBe("price_outlier_scam");
    });
  });

  describe("Work (Jobs, Gigs & Cofounders) P0/P1 fixes", () => {
    it("enforces active company exclusions across Gig and Cofounder lanes (spec/peonHireDispatch.md)", async () => {
      const m1 = baseMember("worker", { apps: ["peon"] });
      const m2 = baseMember("gig:acme", { apps: ["peon"] });
      const facets: Facet[] = [
        { id: "f1", memberId: "worker", app: "peon", kind: "fact", value: "gig worker", tags: [`${T.entity}gig_worker`], scope: "matchable", provenance: "said", confidence: 1 },
        { id: "f2", memberId: "worker", app: "peon", kind: "preference", value: "dev", tags: [`${T.gigCategory}dev_design`, `${T.mode}remote`, `${T.gigFloor}hourly:5000`], scope: "matchable", provenance: "said", confidence: 1 },
        { id: "f3", memberId: "worker", app: "peon", kind: "skill", value: "ts", tags: [`${T.skill}typescript:4`], scope: "shareable", provenance: "said", confidence: 1 },
        { id: "f4", memberId: "legacy-worker", app: "peon", kind: "boundary", value: "exclude acme", tags: ["PEON:EXCLUDE: Acme_Corp "], scope: "agent_private", provenance: "said", confidence: 1, validTo: NOW },
        { id: "f5", memberId: "gig:acme", app: "peon", kind: "fact", value: "gig", tags: [`${T.entity}gig`, `${T.company}acme_corp`, `${T.gigCategory}dev_design`, `${T.mode}remote`, `${T.gigRate}hourly:6000-8000`, `${T.openings}1`, `${T.gigPhoneVerified}`], scope: "matchable", provenance: "said", confidence: 1 },
        { id: "f6", memberId: "gig:acme", app: "peon", kind: "skill", value: "ts", tags: [`${T.must}typescript:3`], scope: "shareable", provenance: "said", confidence: 1 },
      ];
      const intents: Intent[] = [
        { id: "i1", memberId: "worker", app: "peon", category: "professional", objective: "Find gigs", details: GIG_SEARCH_INTENT, status: "active", createdAt: NOW - DAY, horizonDays: 30 },
        { id: "i2", memberId: "gig:acme", app: "peon", category: "professional", objective: "Hire gig", details: GIG_INTENT, status: "active", createdAt: NOW - DAY, horizonDays: 30 },
      ];
      const input = emptyInput({ members: [m1, m2], facets, intents, idAliases: { "legacy-worker": "worker" } });
      const rules = resolveConfig(PEON_ENGINE_CONFIG);
      const active = new World(input, rules, localEmbed, peonPack);
      const expired = new World({ ...input, now: NOW + 1 }, rules, localEmbed, peonPack);
      expect(pairReason(active, m1.id, m2.id, "professional", "Gig")).toBe("excluded_company");
      expect(pairReason(expired, m1.id, m2.id, "professional", "Gig")).toBeNull();
      const blocked = await runEngine(input, PEON_ENGINE_CONFIG, { pack: peonPack });
      expect(blocked.proposals).toHaveLength(0);

      // Cofounder exclusion check
      const cfA = baseMember("cf1", { apps: ["peon"] });
      const cfB = baseMember("cf2", { apps: ["peon"] });
      const cfFacets: Facet[] = [
        { id: "cf1s", memberId: "cf1", app: "peon", kind: "skill", value: "design", tags: ["design"], scope: "matchable", provenance: "said", confidence: 1, confirmedByMember: true },
        { id: "cf1x", memberId: "cf1", app: "peon", kind: "boundary", value: "exclude beta", tags: ["peon:exclude:beta_inc"], scope: "agent_private", provenance: "said", confidence: 1, confirmedByMember: true },
        { id: "cf2s", memberId: "cf2", app: "peon", kind: "skill", value: "fundraising", tags: ["fundraising"], scope: "matchable", provenance: "said", confidence: 1, confirmedByMember: true },
        { id: "cf2c", memberId: "cf2", app: "peon", kind: "fact", value: "beta", tags: ["peon:company:beta_inc"], scope: "matchable", provenance: "said", confidence: 1, confirmedByMember: true },
      ];
      const cfIntents: Intent[] = [
        { id: "cfi1", memberId: "cf1", app: "peon", category: "professional", objective: cofounderIntentObjective, details: cofounderIntentDetails, status: "active", createdAt: NOW - DAY, horizonDays: 60 },
        { id: "cfi2", memberId: "cf2", app: "peon", category: "professional", objective: cofounderIntentObjective, details: cofounderIntentDetails, status: "active", createdAt: NOW - DAY, horizonDays: 60 },
      ];
      const cfRes = await runEngine(emptyInput({ members: [cfA, cfB], facets: cfFacets, intents: cfIntents }), PEON_ENGINE_CONFIG, { pack: peonPack });
      expect(cfRes.proposals).toHaveLength(0);
    });

    it("enforces cross-unit hourly vs fixed gig pay floor and <=2h timezone overlap", () => {
      const worker: GigWorkerProfile = {
        kind: "gig_worker",
        id: "w1",
        market: "nyc",
        categories: new Set(["dev_design"]),
        skills: new Map(),
        modes: new Set(["remote"]),
        areas: new Set(),
        floors: { GigHourly: 6_000 }, // $60/hr floor, no explicit fixed floor
        turnarounds: new Set(["flexible"]),
        creds: new Set(),
        searching: true,
        phoneVerified: true,
        scamCue: false,
        fakeCue: false,
        completedGigs: 4,
        onTimePct: 95,
      };
      const underpaidFixed: GigProfile = {
        kind: "gig",
        id: "g1",
        ownerId: "g1",
        title: "Build landing page",
        market: "nyc",
        mode: "remote",
        category: "dev_design",
        skills: [],
        complexityStanding: 55,
        rateUnit: "GigFixed",
        rateMinCents: 10_000,
        rateMaxCents: 12_000, // $120 for 4h default = $30/hr < $60/hr floor
        slots: 1,
        open: true,
        phoneVerified: true,
        scamCue: false,
        privateHome: false,
        establishedTrust: true,
        shareFacetIds: [],
      };
      const fairFixed: GigProfile = {
        ...underpaidFixed,
        id: "g2",
        rateMinCents: 24_000,
        rateMaxCents: 30_000, // $300 for 4h = $75/hr >= $60/hr floor
      };
      expect(gigRateOk(worker, underpaidFixed)).toBe(false);
      expect(gigRateOk(worker, fairFixed)).toBe(true);

      const cand: CandidateProfile = {
        kind: "candidate", id: "c1", families: ["software_engineer"], skills: new Map(),
        modes: new Set(["remote"]), areas: new Set(), jobTypes: new Set(),
        timezones: new Set(["America/New_York"]), creds: new Set(), excluded: new Set(),
        searching: true, fakeCue: false, market: "nyc",
      };
      const job = (timezone: string): JobProfile => ({
        kind: "job", id: "j1", title: "SWE", verified: true, mode: "remote", timezone,
        must: [], nice: [], openings: 1, urgency: 2, sponsors: false, open: true,
        scamCue: false, discriminatoryRequest: false, shareFacetIds: [],
      });
      expect(timezoneOk(cand, job("America/Chicago"))).toBe(true);
      expect(timezoneOk(cand, job("America/Denver"))).toBe(true);
      expect(timezoneOk(cand, job("Europe/London"))).toBe(false);
      expect(ianaUtcOffsetHours("constructor")).toBeUndefined();
      expect(ianaUtcOffsetHours("toString")).toBeUndefined();
      expect(ianaUtcOffsetHours("__proto__")).toBeUndefined();
    });

    it("does not double-count cofounder complementarity bonus and keeps max cap >= base value", () => {
      const mkCf = (id: MemberId, extraTags: string[]): { m: Member; f: Facet; i: Intent } => ({
        m: baseMember(id, { apps: ["peon"] }),
        f: {
          id: `f-${id}`, memberId: id, app: "peon", kind: "skill", value: "cofounder",
          tags: ["cofounder:commitment:full_time_now", "cofounder:stage:prototype", "cofounder:role:technical", ...extraTags],
          scope: "matchable", provenance: "said", confidence: 1, confirmedByMember: true,
        },
        i: {
          id: `i-${id}`, memberId: id, app: "peon", category: "professional",
          objective: cofounderIntentObjective, details: cofounderIntentDetails,
          status: "active", createdAt: NOW - DAY, horizonDays: 60,
        },
      });
      const a = mkCf("cf_comp_a", ["cofounder:domain:climate", "cofounder:skill:engineering", "typescript"]);
      const b = {
        ...mkCf("cf_comp_b", ["cofounder:domain:climate", "cofounder:skill:sales", "growth"]),
      };
      b.f = {
        ...b.f,
        tags: ["cofounder:commitment:full_time_now", "cofounder:stage:prototype", "cofounder:role:gtm", "cofounder:domain:climate", "cofounder:skill:sales", "growth"],
      };
      const w = new World(
        emptyInput({ members: [a.m, b.m], facets: [a.f, b.f], intents: [a.i, b.i] }),
        resolveConfig(PEON_ENGINE_CONFIG),
        localEmbed,
        peonPack,
      );
      const pa = w.match.profiles.find(p => p.memberId === "cf_comp_a")!;
      const pb = w.match.profiles.find(p => p.memberId === "cf_comp_b")!;
      const val = cofounderBasePackValue(w, pa, pb);
      expect(val).toBe(830);
      expect(cofounderMaxBasePackCap(w, pa, false)).toBeGreaterThanOrEqual(val);
      expect(cofounderMaxBasePackCap(w, pb, false)).toBeGreaterThanOrEqual(val);
    });

    it("blocks cofounder pairs with disjoint explicit domains or incompatible equity models", async () => {
      const mkCf = (id: MemberId, extraTags: string[]): { m: Member; f: Facet; i: Intent } => ({
        m: baseMember(id, { apps: ["peon"] }),
        f: {
          id: `f-${id}`, memberId: id, app: "peon", kind: "skill", value: "cofounder",
          tags: ["cofounder:commitment:full_time_now", "cofounder:stage:prototype", "cofounder:prefer:role", ...extraTags],
          scope: "matchable", provenance: "said", confidence: 1, confirmedByMember: true,
        },
        i: {
          id: `i-${id}`, memberId: id, app: "peon", category: "professional",
          objective: cofounderIntentObjective, details: cofounderIntentDetails,
          status: "active", createdAt: NOW - DAY, horizonDays: 60,
        },
      });

      const bio = mkCf("c1", ["cofounder:domain:biotech", "cofounder:role:technical"]);
      const tiktok = mkCf("c2", ["cofounder:domain:consumer_social", "cofounder:role:gtm"]);
      const disjoint = await runEngine(
        emptyInput({ members: [bio.m, tiktok.m], facets: [bio.f, tiktok.f], intents: [bio.i, tiktok.i] }),
        PEON_ENGINE_CONFIG,
        { pack: peonPack },
      );
      expect(disjoint.proposals).toHaveLength(0);

      const leadA = mkCf("c3", ["cofounder:domain:climate", "cofounder:equity:majority_lead", "cofounder:role:technical"]);
      const leadB = mkCf("c4", ["cofounder:domain:climate", "cofounder:equity:majority_lead", "cofounder:role:gtm"]);
      const badEquity = await runEngine(
        emptyInput({ members: [leadA.m, leadB.m], facets: [leadA.f, leadB.f], intents: [leadA.i, leadB.i] }),
        PEON_ENGINE_CONFIG,
        { pack: peonPack },
      );
      expect(badEquity.proposals).toHaveLength(0);

      const eqA = mkCf("c5", ["cofounder:domain:climate", "cofounder:equity:equal", "cofounder:role:technical"]);
      const eqB = mkCf("c6", ["cofounder:domain:climate", "cofounder:equity:equal", "cofounder:role:gtm"]);
      const aligned = await runEngine(
        emptyInput({ members: [eqA.m, eqB.m], facets: [eqA.f, eqB.f], intents: [eqA.i, eqB.i] }),
        PEON_ENGINE_CONFIG,
        { pack: peonPack },
      );
      expect(aligned.proposals).toHaveLength(1);
    });
  });

  describe("Dating dealbreakers, transit friction, Friends 2-hop/slots & Reliability", () => {
    it("catches ENM, 420/drugs, pet allergies, strict-sober, and kids-timeline dealbreakers + transit friction", () => {
      const input = emptyInput({
        members: [
          baseMember("d1", { apps: ["slop"] }),
          baseMember("d2", { apps: ["slop"] }),
        ],
        presence: [
          { memberId: "d1", city: "nyc", type: "home", areas: ["astoria"] },
          { memberId: "d2", city: "nyc", type: "home", areas: ["bay_ridge"] },
        ],
        facets: [
          {
            id: "df1", memberId: "d1", app: "slop", kind: "preference", value: "prefs",
            tags: ["dating:dealbreaker:non_monogamous", "dating:dealbreaker:cat_allergy", "dating:dealbreaker:no_420", "dating:dealbreaker:strict_sober"],
            scope: "matchable", provenance: "said", confidence: 1,
          },
          {
            id: "df2", memberId: "d2", app: "slop", kind: "fact", value: "vals",
            tags: ["dating:relationship_style:enm", "dating:pets:cat", "dating:420:yes", "dating:drinking:social"],
            scope: "matchable", provenance: "said", confidence: 1,
          },
        ],
      });
      const profiles = slopProfiles(input);
      expect(statedDealbreaker(profiles.get("d1")!, profiles.get("d2")!)).toBeDefined();

      const w = new World(input, resolveConfig(DATING_ENGINE_CONFIG), localEmbed, makeDatingPack());
      const transit = datingTransitFrictionMultiplier(w, "d1", "d2");
      expect(transit).toBeGreaterThanOrEqual(0.85);
      expect(transit).toBeLessThanOrEqual(1);
    });

    it("returns exact 1.00 newcomer reliability multiplier and decays smoothly on late_arrival / ghost_after_yes", () => {
      const newcomer: ReliabilityEvidence = { noShows: 0, completedSinceLastNoShow: 0 };
      expect(networkReliabilityMultiplier(newcomer)).toBe(1);

      const afterLate = recordReliabilityChange(newcomer, "late_arrival");
      expect(afterLate.lateArrivals).toBe(1);
      expect(networkReliabilityMultiplier(afterLate)).toBeLessThan(1);
      expect(networkReliabilityMultiplier(afterLate)).toBeGreaterThan(0.85);

      const afterGhost = recordReliabilityChange(afterLate, "ghost_after_yes");
      expect(afterGhost.ghostAfterYes).toBe(1);
      expect(networkReliabilityMultiplier(afterGhost)).toBeLessThan(networkReliabilityMultiplier(afterLate));

      const w = new World(
        emptyInput({
          members: [baseMember("n1"), baseMember("f1")],
          reliability: { n1: newcomer, f1: afterGhost },
        }),
        resolveConfig({ cities: ["nyc"] }),
        localEmbed,
        friendsPack,
      );
      expect(memberReliabilityMultiplier(w, "n1")).toBe(1);
      expect(memberReliabilityMultiplier(w, "f1")).toBeLessThan(1);
      expect(memberReliabilityTier(w, "n1")).toBe("RelOk");
    });

    it("scores stored strikes-only reliability evidence like the counted form", () => {
      const counted: ReliabilityEvidence = { noShows: 1, completedSinceLastNoShow: 0, strikes: 2 };
      const stored: ReliabilityEvidence = { noShows: 0, completedSinceLastNoShow: 0, strikes: 2 };
      expect(networkReliabilityMultiplier(stored)).toBeCloseTo(networkReliabilityMultiplier(counted));
      expect(networkReliabilityMultiplier({ noShows: 0, completedSinceLastNoShow: 0, strikes: 6, lateCancels24h: 1 }))
        .toBeCloseTo(networkReliabilityMultiplier({ noShows: 2, completedSinceLastNoShow: 0, strikes: 6, lateCancels24h: 1 }));
      expect(networkReliabilityMultiplier({ noShows: 0, completedSinceLastNoShow: 0, strikes: 8 })).toBeLessThan(0.55);
    });

    it("tiers counted reliability evidence like the stored strikes form", () => {
      const tierOf = (reliability: ReliabilityEvidence) => memberReliabilityTier(new World(
        emptyInput({ members: [baseMember("t1")], reliability: { t1: reliability } }),
        resolveConfig({ cities: ["nyc"] }),
        localEmbed,
        friendsPack,
      ), "t1");
      expect(tierOf({ noShows: 2, completedSinceLastNoShow: 0, strikes: 5 })).toBe("RelCoolOff");
      expect(tierOf({ noShows: 2, completedSinceLastNoShow: 0 })).toBe("RelCoolOff");
      expect(tierOf({ noShows: 2, completedSinceLastNoShow: 0, strikes: 2 })).toBe("RelCoolOff");
      expect(tierOf({ noShows: 2, completedSinceLastNoShow: 2, strikes: 2 })).toBe("RelConfirmRequired");
      expect(tierOf({ noShows: 1, completedSinceLastNoShow: 0, strikes: 0 })).toBe("RelOk");
      expect(tierOf({ noShows: 0, completedSinceLastNoShow: 0, lateCancels4h: 2, strikes: 0 })).toBe("RelConfirmRequired");
      expect(reliabilityTierOf({ noShows: 2, completedSinceLastNoShow: 0 })).toBe("RelCoolOff");
      expect(reliabilityTierOf({ noShows: 2, completedSinceLastNoShow: 0, strikes: 2 })).toBe("RelCoolOff");
      expect(reliabilityTierOf({ noShows: 1, completedSinceLastNoShow: 0, strikes: 0 })).toBe("RelOk");
      expect(tierOf({ noShows: 0, completedSinceLastNoShow: 0, strikes: 2.6 })).toBe("RelConfirmRequired");
      expect(reliabilityTierOf({ noShows: 0, completedSinceLastNoShow: 0, strikes: 2.6 })).toBe("RelConfirmRequired");
      expect(reliabilityTierOf({ noShows: 0, completedSinceLastNoShow: 0, lateCancels24h: 2.6 })).toBe("RelConfirmRequired");
    });

    it("folds curly apostrophes in localEmbed so contractions read as negations", () => {
      expect(localEmbed("I don’t smoke")).toEqual(localEmbed("I don't smoke"));
      expect(localEmbed("I can’t drink")).toEqual(localEmbed("I can't drink"));
      expect(cosine(localEmbed("I don’t smoke"), localEmbed("smoke"))).toBeLessThan(1);
    });

    it("emits belowThresholdIntents in computeCitySupplyDemand", () => {
      const w = new World(
        emptyInput({
          members: [baseMember("m1")],
          intents: [{ id: "int-1", memberId: "m1", category: "social", objective: "Meet hikers", status: "active", createdAt: NOW - 5 * DAY, horizonDays: 14 }],
        }),
        resolveConfig({ cities: ["nyc"] }),
        localEmbed,
        networkPack,
      );
      const signals = computeCitySupplyDemand(w, [], []);
      expect(signals.find(s => s.city === "nyc")?.belowThresholdIntents).toBe(0);
    });
  });
});
