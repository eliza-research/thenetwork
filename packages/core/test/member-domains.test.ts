// spec/memberDomains.md, "Each brand maps to its default set of domains"
// spec/memberDomains.md, "Age determines which domains a member may enable"
// spec/memberDomains.md, "Photos apply only to adult dating and the business firewall applies only to business"
// spec/consoleNavigation.md, "The filter bar dims the filters that do not apply to the open tab"

import { describe, expect, test } from "vitest";
import {
  APP_TO_DOMAIN,
  publicAppId,
  toAppId,
  isAppId,
  BRAND_DEFAULT_DOMAINS,
  CityMatchmakerRegistry,
  DOMAIN_IDS,
  DOMAIN_LABELS,
  DOMAIN_TO_APP,
  ExternalProspectCache,
  appToCoreCode,
  brandDefaultDomains,
  buildQualityGatedNetworkInviteScript,
  canEnableDomain,
  defaultDomainsForJoin,
  domainAllowedForAge,
  domainAllowsPhotos,
  domainRequiresCareerFirewall,
  evaluateDensityTier,
  isAppAllowedToReadExternalProspects,
  isCareerDomain,
  isLoveDomain,
  isDomainId,
  isFriendshipDomain,
  mapOntologyToOutcomePolicy,
  matchmakerAppFriendship,
  matchmakerAppNtwrk,
  matchmakerAppCareer,
  matchmakerAppLove,
  rankVenuesForMatch,
  seedVenuesForCity,
  toDomainId,
  type ConnectionOntologySpecLike,
  type MemberDomain,
  type MemberDomainBrand,
  type MemberVenuePrefs,
} from "../src/index.ts";
import { filterApplies, filterDimmed, type DrawerTab } from "../src/generated/consoleNavigation.ts";

describe("memberDomains generated decisions", () => {
  test("brandDefaultDomains maps each brand to its default domain set", () => {
    expect(brandDefaultDomains("LoveBrand")).toEqual(["Love"]);
    expect(brandDefaultDomains("CareerBrand")).toEqual(["Career"]);
    expect(brandDefaultDomains("FriendshipBrand")).toEqual(["Friendship"]);
    expect(new Set(brandDefaultDomains("NtwrkBrand"))).toEqual(new Set(["Love", "Friendship", "Career"]));
  });

  test("under-13 members get empty defaults and cannot enable any domain", () => {
    const brands: MemberDomainBrand[] = ["NtwrkBrand", "LoveBrand", "CareerBrand", "FriendshipBrand"];
    const domains: MemberDomain[] = ["Love", "Friendship", "Career"];
    for (const age of [-1, 0, 12]) {
      for (const brand of brands) {
        expect(defaultDomainsForJoin(brand, age)).toEqual([]);
      }
      for (const domain of domains) {
        expect(domainAllowedForAge(domain, age)).toBe(false);
        expect(canEnableDomain(domain, age, false, false)).toBe(false);
        expect(domainAllowsPhotos(domain, age)).toBe(false);
      }
    }
  });

  test("minors aged 13-17 can only enable Friendship and never Dating, Business, or photos", () => {
    for (const age of [13, 15, 17]) {
      expect(domainAllowedForAge("Friendship", age)).toBe(true);
      expect(domainAllowedForAge("Love", age)).toBe(false);
      expect(domainAllowedForAge("Career", age)).toBe(false);

      expect(canEnableDomain("Friendship", age, false, false)).toBe(true);
      expect(canEnableDomain("Friendship", age, true, false)).toBe(false);
      expect(canEnableDomain("Friendship", age, false, true)).toBe(false);
      expect(canEnableDomain("Love", age, false, false)).toBe(false);
      expect(canEnableDomain("Career", age, false, false)).toBe(false);

      expect(defaultDomainsForJoin("NtwrkBrand", age)).toEqual(["Friendship"]);
      expect(defaultDomainsForJoin("FriendshipBrand", age)).toEqual(["Friendship"]);
      expect(defaultDomainsForJoin("LoveBrand", age)).toEqual([]);
      expect(defaultDomainsForJoin("CareerBrand", age)).toEqual([]);

      expect(domainAllowsPhotos("Love", age)).toBe(false);
      expect(domainAllowsPhotos("Friendship", age)).toBe(false);
      expect(domainAllowsPhotos("Career", age)).toBe(false);
    }
  });

  test("adults 18+ can enable all domains unless banned or held, and photos apply only to adult Dating", () => {
    for (const age of [18, 29, 65]) {
      expect(new Set(defaultDomainsForJoin("NtwrkBrand", age))).toEqual(new Set(["Love", "Friendship", "Career"]));
      expect(defaultDomainsForJoin("LoveBrand", age)).toEqual(["Love"]);
      expect(defaultDomainsForJoin("CareerBrand", age)).toEqual(["Career"]);
      expect(defaultDomainsForJoin("FriendshipBrand", age)).toEqual(["Friendship"]);

      for (const domain of ["Love", "Friendship", "Career"] as const) {
        expect(canEnableDomain(domain, age, false, false)).toBe(true);
        expect(canEnableDomain(domain, age, true, false)).toBe(false);
        expect(canEnableDomain(domain, age, false, true)).toBe(false);
      }

      expect(domainAllowsPhotos("Love", age)).toBe(true);
      expect(domainAllowsPhotos("Friendship", age)).toBe(false);
      expect(domainAllowsPhotos("Career", age)).toBe(false);
    }
  });

  test("business firewall applies strictly to Business", () => {
    expect(domainRequiresCareerFirewall("Career")).toBe(true);
    expect(domainRequiresCareerFirewall("Love")).toBe(false);
    expect(domainRequiresCareerFirewall("Friendship")).toBe(false);
  });
});

describe("core domain types and helpers", () => {
  test("DOMAIN_IDS, labels, mappings, and guards work for both DomainId and AppId", () => {
    expect(DOMAIN_IDS).toEqual(["love", "friendship", "career"]);
    expect(DOMAIN_LABELS).toEqual({ love: "Love", friendship: "Friendship", career: "Career" });
    expect(DOMAIN_TO_APP).toEqual({ love: "love", friendship: "friendship", career: "career" });
    expect(APP_TO_DOMAIN).toEqual({ love: "love", friendship: "friendship", career: "career", ntwrk: null });
    expect(BRAND_DEFAULT_DOMAINS).toEqual({
      love: ["love"],
      career: ["career"],
      friendship: ["friendship"],
      ntwrk: ["love", "friendship", "career"],
    });

    expect(isDomainId("love")).toBe(true);
    expect(isDomainId("friendship")).toBe(true);
    expect(isDomainId("career")).toBe(true);
    for (const domain of DOMAIN_IDS) {
      const brand = publicAppId(domain);
      expect(isDomainId(brand)).toBe(false);
      expect(isAppId(brand)).toBe(false);
      expect(toAppId(brand)).toBe(domain);
      expect(toAppId(domain)).toBe(domain);
      expect(toDomainId(brand)).toBe(domain);
      expect(toDomainId(domain)).toBe(domain);
    }
    expect(isDomainId(42)).toBe(false);
    expect(toAppId("constructor")).toBeUndefined();
    expect(toAppId(null)).toBeUndefined();
    expect(toDomainId("ntwrk")).toBeUndefined();

    expect(isLoveDomain("love")).toBe(true);
    expect(isLoveDomain("friendship")).toBe(false);

    expect(isCareerDomain("career")).toBe(true);
    expect(isCareerDomain("love")).toBe(false);

    expect(isFriendshipDomain("friendship")).toBe(true);
    expect(isFriendshipDomain("career")).toBe(false);
  });

  test("venues and externalMatchmaker accept DomainId and AppId seamlessly", async () => {
    expect(appToCoreCode("love")).toBe(matchmakerAppLove);
    expect(appToCoreCode("career")).toBe(matchmakerAppCareer);
    expect(appToCoreCode("friendship")).toBe(matchmakerAppFriendship);
    expect(appToCoreCode("ntwrk")).toBe(matchmakerAppNtwrk);

    expect(isAppAllowedToReadExternalProspects("love")).toBe(true);
    expect(isAppAllowedToReadExternalProspects("career")).toBe(false);
    expect(isAppAllowedToReadExternalProspects("friendship")).toBe(false);

    const registry = new CityMatchmakerRegistry();
    const pLove = registry.selectPersona({
      city: "nyc",
      app: "love",
      memberGender: "woman",
      targetProspectGender: "man",
      tieBreakSeed: "seed-1",
    });
    expect(pLove?.id).toBeTruthy();

    const cache = new ExternalProspectCache("unit-test-hmac-secret-0123456789");
    const upserted = await cache.upsertProspect({
      id: "ext-1",
      city: "nyc",
      sourcePlatform: "hinge",
      assignedPersona: pLove!,
      platformHandleKey: "handle-1",
      firstName: "Alex",
      statedAge: 28,
      gender: "man",
      seeks: ["woman"],
      neighborhood: "Flatiron",
      rawFacets: { interest: "coffee" },
      consentState: "intro_single_only",
      nowMs: 1_700_000_000_000,
    });
    expect(upserted.ok).toBe(true);
    if (upserted.ok) {
      expect(cache.getForApp("love", upserted.record.dedupeHash)?.id).toBe("ext-1");
      expect(cache.getForApp("career", upserted.record.dedupeHash)).toBeUndefined();
    }

    const validInviteGate = {
      meetupCompleted: true,
      memberAttended: true,
      prospectAttended: true,
      safetyOrRedFlag: false,
      catfishOrAgeMismatch: false,
      memberQualityPositive: true,
      memberVouchedForOthers: true,
      statedAge: 28,
      optedOut: false,
      banned: false,
      alreadyMember: false,
      inviteAttempts: 0,
      safeFollowupWindow: true,
    };
    const inviteFriendship = buildQualityGatedNetworkInviteScript(
      validInviteGate,
      { variant: "mutual_spark", app: "friendship", memberFirstName: "Maya", cityName: "NYC" }
    );
    expect(inviteFriendship.ok).toBe(true);

    const workOntology: ConnectionOntologySpecLike = {
      id: "work_hiring",
      defaultCategory: "professional",
      defaultFormat: "one_to_one",
      sizeRange: [2, 2],
      defaultFreeAnchor: false,
      requiresHighDiscretion: true,
    };
    expect(mapOntologyToOutcomePolicy("career", workOntology)).toMatchObject({ venueMode: "professional", teenFriendEligible: false });

    const loveOntology: ConnectionOntologySpecLike = {
      id: "love",
      defaultCategory: "romance",
      defaultFormat: "one_to_one",
      sizeRange: [2, 2],
      defaultFreeAnchor: false,
      requiresHighDiscretion: false,
    };
    expect(mapOntologyToOutcomePolicy("love", loveOntology)).toMatchObject({ venueMode: "love", teenFriendEligible: false });

    const friendshipOntology: ConnectionOntologySpecLike = {
      id: "friendship",
      defaultCategory: "social",
      defaultFormat: "small_group",
      sizeRange: [2, 6],
      defaultFreeAnchor: false,
      requiresHighDiscretion: false,
    };
    expect(mapOntologyToOutcomePolicy("friendship", friendshipOntology, { hasMinor: true })).toMatchObject({ venueMode: "group", teenFriendEligible: true });

    expect(evaluateDensityTier("friendship", 5)).toBe("medium");
    expect(evaluateDensityTier("love", 5)).toBe("dense");

    const venues = seedVenuesForCity("nyc");
    const prefs: MemberVenuePrefs[] = [
      {
        memberId: "m1",
        age: 29,
        drinksAlcohol: true,
        vegetarian: false,
        vegan: false,
        wheelchairNeeded: false,
        maxBudgetTier: 3,
        visitedVenueIds: [],
        rejectedVenueIds: [],
      },
    ];
    const startMs = Date.UTC(2026, 10, 18, 18, 0, 0);
    const rankedCareer = rankVenuesForMatch(venues, { city: "nyc", memberAreas: ["Flatiron"], members: prefs, startMs, mode: "love", app: "career" }, startMs);
    const rankedDomain = rankVenuesForMatch(venues, { city: "nyc", memberAreas: ["Flatiron"], members: prefs, startMs, mode: "love", domain: "career" }, startMs);
    expect(rankedDomain.map(r => r.venue.id)).toEqual(rankedCareer.map(r => r.venue.id));
  });
});

describe("consoleNavigation DomainsKey filter rules", () => {
  test("DomainsKey applies to data tabs and is dimmed on tool tabs", () => {
    const activeTabs: DrawerTab[] = ["ReviewTab", "FeedTab", "PipelineTab", "SafetyTab", "RequestsTab", "MetricsTab", "EngineTab"];
    const dimmedTabs: DrawerTab[] = ["LabTab", "ConfigTab", "GameTab"];

    for (const tab of activeTabs) {
      expect(filterApplies(tab, "DomainsKey")).toBe(true);
      expect(filterDimmed(true, tab, "DomainsKey")).toBe(false);
    }
    for (const tab of dimmedTabs) {
      expect(filterApplies(tab, "DomainsKey")).toBe(false);
      expect(filterDimmed(true, tab, "DomainsKey")).toBe(true);
      expect(filterDimmed(false, tab, "DomainsKey")).toBe(false);
    }
  });
});
