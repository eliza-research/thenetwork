// spec/marketingPolicy.md, "Story: Hire and pay only verified adult participants within campaign limits"; spec/marketingPolicy.md, "Story: Enforce agent subscription caps and the global STOP fence"
import { describe, expect, onTestFinished, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { dropDb, migratedDb, pgAvailable } from "../../../packages/platform/test/pg.ts";
import {
  canActivateCityExpansion,
  checkCityHiringCompliance,
  evaluateCityStageReadiness,
  matchesCityTransitOrLocality,
  registerCityPack,
  requireCityPack,
} from "../src/cities.ts";
import { CrowdsourcingEngine } from "../src/crowdsourcing.ts";
import { keyedContactHash, PolicyViolationError } from "../src/policy.ts";
import { createMarketingServer } from "../src/server.ts";
import { MemoryMarketingStore, PgMarketingStore, type MarketingStore } from "../src/store.ts";

async function makeStore(
  prefix: string,
  clock: SimClock,
  hashKey: string,
): Promise<MarketingStore> {
  if (pgAvailable) {
    const dbUrl = await migratedDb(prefix);
    onTestFinished(() => dropDb(dbUrl));
    const pgStore = new PgMarketingStore(dbUrl, { clock, hashKey });
    onTestFinished(() => pgStore.close());
    return pgStore;
  }
  return new MemoryMarketingStore({ clock, hashKey });
}

describe("City hiring compliance, stage-readiness safety/STOP gates, and metacharacter-safe locality screening", () => {
  test("GET /api/cities and GET /api/ops-summary block pre-scaling city promotions during active safety violations or >=300 bps STOP rates", async () => {
    if (process.env.REQUIRE_PG === "1") {
      expect(pgAvailable).toBe(true);
    }
    const clock = new SimClock(Date.parse("2026-12-13T18:00:00.000Z"));
    const hashKey = "cities-readiness-safety-key-0123456789ab";
    const env: Record<string, string | undefined> = {
      NODE_ENV: "test",
      MARKETING_ENV: "test",
      PLATFORM_HASH_KEY: hashKey,
      MARKETING_HASH_KEY: hashKey,
    };
    const store = await makeStore("cities_readiness_safety", clock, hashKey);

    const sfCamp = await store.createCampaign({
      slug: "sf-kindling-readiness-gate",
      name: "SF Waitlist Kindling Readiness Gate",
      city: "sf",
      appId: "friends",
      monthlyBudgetCents: 600_000,
      dailyCapCents: 60_000,
      maxTaskCents: 120_000,
      billingArmed: false,
      status: "active",
    });

    await store.recordAttributionEvent({
      campaignId: sfCamp.id,
      city: "sf",
      appId: "friends",
      eventKind: "signup_verified_adult",
      count: 220,
      dedupeKey: "sf-verified-adults-220",
    });
    for (let i = 0; i < 12; i += 1) {
      await store.createBdDeal({
        campaignId: sfCamp.id,
        city: "sf",
        venueName: `SF Partner Venue ${i + 1}`,
        vertical: "friends",
        stage: "live",
        offeredCents: 5_000,
      });
    }

    const srv = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      env,
    });
    onTestFinished(() => srv.stop());

    const headers = { authorization: `Bearer ${srv.token}` };

    const healthyRes = await fetch(`${srv.url}/api/cities`, { headers });
    expect(healthyRes.status).toBe(200);
    const healthyJson = (await healthyRes.json()) as {
      cities: Array<{
        code: string;
        readiness: {
          currentStage: string;
          nextStage: string | null;
          canPromote: boolean;
          blockers: string[];
        };
      }>;
    };
    const sfHealthy = healthyJson.cities.find((c) => c.code === "sf");
    expect(sfHealthy?.readiness.currentStage).toBe("waitlist_kindling");
    expect(sfHealthy?.readiness.nextStage).toBe("liquidity_seeding");
    expect(sfHealthy?.readiness.canPromote).toBe(true);
    expect(sfHealthy?.readiness.blockers).toEqual([]);

    srv.analytics.recordSafetyViolation("teen_violation", 1);

    const breachedRes = await fetch(`${srv.url}/api/cities`, { headers });
    expect(breachedRes.status).toBe(200);
    const breachedJson = (await breachedRes.json()) as typeof healthyJson;
    const sfBreached = breachedJson.cities.find((c) => c.code === "sf");
    expect(sfBreached?.readiness.canPromote).toBe(false);
    expect(sfBreached?.readiness.blockers).toEqual(
      expect.arrayContaining([expect.stringMatching(/Zero safety violations required \(found 1\)/)]),
    );

    const opsRes = await fetch(`${srv.url}/api/ops-summary`, { headers });
    expect(opsRes.status).toBe(200);
    const opsJson = (await opsRes.json()) as {
      overview: { safetyViolations: number };
      cities: typeof healthyJson.cities;
    };
    expect(opsJson.overview.safetyViolations).toBe(1);
    const sfOps = opsJson.cities.find((c) => c.code === "sf");
    expect(sfOps?.readiness.canPromote).toBe(false);

    // High STOP rate (>= 300 bps) also blocks pre-scaling promotions, and live_matching -> scaling enforces platform/SLA health
    const sfStopBlocked = evaluateCityStageReadiness(requireCityPack("sf"), {
      verifiedWaitlistAdults: 220,
      signedVenues: 12,
      trailing30dStopRateBps: 315,
      safetyViolations: 0,
    });
    expect(sfStopBlocked.canPromote).toBe(false);
    expect(sfStopBlocked.blockers).toEqual(
      expect.arrayContaining([expect.stringMatching(/STOP rate \(315 bps\) must be < 300 bps/)]),
    );

    const unhealthyScaling = evaluateCityStageReadiness(
      { ...requireCityPack("london"), stage: "live_matching" },
      {
        verifiedWaitlistAdults: 300,
        signedVenues: 20,
        activeAdults: 80,
        parityRatio: 0.72,
        reviewSlaHealthy: false,
        trailing30dCpaCents: 600,
        trailing30dStopRateBps: 50,
        safetyViolations: 0,
      },
    );
    expect(unhealthyScaling.nextStage).toBe("scaling");
    expect(unhealthyScaling.canPromote).toBe(false);
    expect(unhealthyScaling.blockers).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/platformActive=false/),
        expect.stringMatching(/Active adult pool unmet: 80\/250/),
        expect.stringMatching(/Cohort parity outside 45-55% band/),
        expect.stringMatching(/Core review queue SLA is unhealthy/),
      ]),
    );
  });

  test("canActivateCityExpansion and evaluateCityStageReadiness fail closed on NaN or non-finite readiness metrics", () => {
    const sfNanExpansion = canActivateCityExpansion("sf", Number.NaN, Number.NaN);
    expect(sfNanExpansion.ready).toBe(false);
    expect(sfNanExpansion.verifiedStage2Adults).toBe(0);
    expect(sfNanExpansion.signedVenues).toBe(0);
    expect(sfNanExpansion.blockers.length).toBeGreaterThan(0);

    const nycNanExpansion = canActivateCityExpansion("nyc", Number.NaN, 0);
    expect(nycNanExpansion.ready).toBe(false);
    expect(nycNanExpansion.verifiedStage2Adults).toBe(0);
    expect(nycNanExpansion.blockers.length).toBeGreaterThan(0);

    const sfNanStage = evaluateCityStageReadiness(requireCityPack("sf"), {
      verifiedWaitlistAdults: Number.NaN,
      signedVenues: Number.NaN,
      trailing30dStopRateBps: Number.NaN,
      safetyViolations: Number.NaN,
    });
    expect(sfNanStage.canPromote).toBe(false);
    expect(sfNanStage.waitlistCount).toBe(0);
    expect(sfNanStage.signedVenuesCount).toBe(0);
    expect(sfNanStage.blockers.length).toBeGreaterThan(0);

    const nycNanScaling = evaluateCityStageReadiness(requireCityPack("nyc"), {
      verifiedWaitlistAdults: 500,
      signedVenues: 30,
      trailing30dCpaCents: Number.NaN,
      trailing30dStopRateBps: Number.NaN,
      safetyViolations: Number.NaN,
    });
    expect(nycNanScaling.canPromote).toBe(false);
    expect(nycNanScaling.blockers.length).toBeGreaterThanOrEqual(3);
  });

  test("checkCityHiringCompliance and CrowdsourcingEngine.buildHiringPacket enforce W-2/PAYE agency staffing across all non-w2_agency modes and agency_booking", async () => {
    if (process.env.REQUIRE_PG === "1") {
      expect(pgAvailable).toBe(true);
    }
    const clock = new SimClock(Date.parse("2026-12-13T18:05:00.000Z"));
    const hashKey = "cities-hiring-w2-key-0123456789abcdef";
    const store = await makeStore("cities_hiring_w2", clock, hashKey);
    const engine = new CrowdsourcingEngine({ store, clock, env: { MARKETING_ENV: "test" } });

    const sfCreatorBypass = checkCityHiringCompliance({
      city: "sf",
      role: "street_fliering",
      contractorMode: "creator_direct",
    });
    expect(sfCreatorBypass.allowed).toBe(false);

    const laEventCreatorBypass = checkCityHiringCompliance({
      city: "la",
      role: "event_activation",
      contractorMode: "creator_direct",
    });
    expect(laEventCreatorBypass.allowed).toBe(false);

    const londonAgency1099Bypass = checkCityHiringCompliance({
      city: "london",
      role: "agency_booking",
      contractorMode: "1099_direct",
    });
    expect(londonAgency1099Bypass.allowed).toBe(false);

    expect(() =>
      engine.buildHiringPacket("street_fliering", "sf", 25_000, {
        contractorMode: "creator_direct",
      }),
    ).toThrow(PolicyViolationError);

    expect(() =>
      engine.buildHiringPacket("agency_booking", "london", 40_000, {
        contractorMode: "1099_direct",
      }),
    ).toThrow(PolicyViolationError);

    // Compliant W-2/PAYE agency booking and independent creator_video remain allowed
    const londonAgencyW2 = engine.buildHiringPacket("agency_booking", "london", 40_000, {
      contractorMode: "w2_agency",
    });
    expect(londonAgencyW2.city).toBe("london");

    const sfCreatorVideo = engine.buildHiringPacket("creator_video", "sf", 25_000);
    expect(sfCreatorVideo.role).toBe("creator_video");
  });

  test("POST /api/humans/:id/screen and matchesCityTransitOrLocality safely escape regex metacharacters and match punctuation-bounded locality tokens", async () => {
    if (process.env.REQUIRE_PG === "1") {
      expect(pgAvailable).toBe(true);
    }
    const clock = new SimClock(Date.parse("2026-12-13T18:10:00.000Z"));
    const hashKey = "cities-locality-regex-key-0123456789ab";
    const env: Record<string, string | undefined> = {
      NODE_ENV: "test",
      MARKETING_ENV: "test",
      PLATFORM_HASH_KEY: hashKey,
      MARKETING_HASH_KEY: hashKey,
    };
    const store = await makeStore("cities_locality_regex", clock, hashKey);

    const basePack = requireCityPack("chicago");
    registerCityPack({
      ...basePack,
      code: "stl_metro_regex_gate",
      label: "St. Louis (Metro)",
      isPrimaryLaunch: false,
      platformActive: false,
      stage: "waitlist_kindling",
      transitKeywords: ["metrolink [red]", "st. charles", "c++ district"],
    });

    // Must not throw SyntaxError on "c++ district" or "[red]", must match trailing ")" / "]", and must not treat "." as wildcard
    expect(
      matchesCityTransitOrLocality(
        "stl_metro_regex_gate",
        "I commute from St. Louis (Metro) via Metrolink [Red] every weekday.",
      ),
    ).toBe(true);
    expect(
      matchesCityTransitOrLocality(
        "stl_metro_regex_gate",
        "I live near StX Charles with zero transit match.",
      ),
    ).toBe(false);

    const email = "applicant.stl@example.com";
    const hmac = keyedContactHash("email", email, env)!;
    const human = await store.upsertHuman({
      handleOrEmailHmac: hmac,
      displayLabel: "Jordan Ellis",
      channel: "craigslist",
      city: "stl_metro_regex_gate",
      role: "applicant",
      contactEmail: email,
      lowestAge: 24,
    });

    const srv = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      env,
    });
    onTestFinished(() => srv.stop());

    const screenRes = await fetch(`${srv.url}/api/humans/${encodeURIComponent(human.id)}/screen`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${srv.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        statedAge: 24,
        assign: false,
        filterToken: "STL_METRO_REGEX_GATE 18+ CONFIRMED",
        replyText:
          "STL_METRO_REGEX_GATE 18+ CONFIRMED — I live in St. Louis (Metro) right off Metrolink [Red], 3 years street team ambassador experience, https://example.com/intro-clip",
      }),
    });
    expect(screenRes.status).toBe(200);
    const screenJson = (await screenRes.json()) as {
      screen: { passed: boolean; score: number; reasons: string[] };
    };
    expect(screenJson.screen.passed).toBe(true);
    expect(screenJson.screen.score).toBe(100);
    expect(screenJson.screen.reasons).toEqual([]);
  });
});
