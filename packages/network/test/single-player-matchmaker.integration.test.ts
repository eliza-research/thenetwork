import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import {
  containsUrlOrBrandSpam,
  DAY,
  hasExplicitAiMatchmakerDisclosure,
  HOUR,
  SimClock,
  type MemberId,
} from "@thenetwork/core";
import { bootSimulationMode, buildMockServicesEnv, type SimulationModeRuntime } from "../../mock-services/src/index.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import {
  CompositeExternalRecProvider,
  SimulatedExternalProvider,
} from "../../platform/src/external-recs/index.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import {
  ExternalMatchmakerRunner,
  type ExternalMatchmakerAttributionRecord,
  type SparseMemberSourcingRequest,
} from "../service/external-matchmaker-runner.ts";
import {
  createDefaultExternalRecProvider,
  ExternalFallbackOrchestrator,
  isSimulatedExternalProviderAllowed,
  SimulatedExternalProviderForbiddenError,
  type SupplyGapPocketSignal,
} from "../service/fallback.ts";
import { NetworkService } from "../service/service.ts";

const START_MS = Date.UTC(2026, 11, 6, 16, 0, 0);
const STRONG_KEY = "k".repeat(40);

describe("Single-Player External Fallback Fail-Closed Guard & Simulation Env", () => {
  test("buildMockServicesEnv wires NETWORK_EXTERNAL_FALLBACK=1, LIVE=1, and manifest-registered twin URLs", () => {
    const env = buildMockServicesEnv("http://127.0.0.1:4999");
    expect(env.SIMULATION_MODE).toBe("1");
    expect(env.PLATFORM_ENV).toBe("dev");
    expect(env.NETWORK_EXTERNAL_FALLBACK).toBe("1");
    expect(env.NETWORK_EXTERNAL_FALLBACK_LIVE).toBe("1");
    expect(env.MOCK_SERVICES_URL).toBe("http://127.0.0.1:4999");
    expect(env.UPWORK_API_BASE_URL).toBe("http://127.0.0.1:4999/exchange/upwork");
    expect(env.YC_API_BASE_URL).toBe("http://127.0.0.1:4999/jobs/yc");
  });

  test("fail-closed guard blocks SimulatedExternalProvider in production, staging, and undeclared envs", () => {
    const clock = new SimClock(START_MS);

    expect(isSimulatedExternalProviderAllowed({ PLATFORM_ENV: "production" })).toBe(false);
    expect(isSimulatedExternalProviderAllowed({ PLATFORM_ENV: "production", SIMULATION_MODE: "1" })).toBe(false);
    expect(isSimulatedExternalProviderAllowed({ PLATFORM_ENV: "staging" })).toBe(false);
    expect(isSimulatedExternalProviderAllowed({ PLATFORM_ENV: "dev", NODE_ENV: "production" })).toBe(false);
    expect(isSimulatedExternalProviderAllowed({})).toBe(false);
    expect(isSimulatedExternalProviderAllowed({ PLATFORM_ENV: "dev" })).toBe(true);
    expect(isSimulatedExternalProviderAllowed({ SIMULATION_MODE: "1" })).toBe(true);
    expect(isSimulatedExternalProviderAllowed({ NODE_ENV: "test" })).toBe(true);

    // Direct provider creation refuses synthetic fallback in staging/production
    expect(() =>
      createDefaultExternalRecProvider({
        clock,
        env: { PLATFORM_ENV: "production" },
        allowLiveNetwork: false,
      }),
    ).toThrow(SimulatedExternalProviderForbiddenError);

    expect(() =>
      createDefaultExternalRecProvider({
        clock,
        env: { PLATFORM_ENV: "staging" },
        allowLiveNetwork: false,
      }),
    ).toThrow(SimulatedExternalProviderForbiddenError);

    // Explicitly injecting SimulatedExternalProvider in production/staging is also blocked
    expect(() =>
      createDefaultExternalRecProvider({
        clock,
        env: { PLATFORM_ENV: "production" },
        providers: [new SimulatedExternalProvider()],
      }),
    ).toThrow(SimulatedExternalProviderForbiddenError);

    expect(() =>
      new ExternalFallbackOrchestrator({
        clock,
        env: { PLATFORM_ENV: "staging" },
        provider: new CompositeExternalRecProvider({
          clock,
          providers: [new SimulatedExternalProvider()],
          allowLiveNetwork: false,
        }),
      }),
    ).toThrow(SimulatedExternalProviderForbiddenError);

    // Enabling real live providers in production succeeds cleanly without SimulatedExternalProvider
    const liveProvider = createDefaultExternalRecProvider({
      clock,
      env: { PLATFORM_ENV: "production", NETWORK_EXTERNAL_FALLBACK_LIVE: "1" },
      allowLiveNetwork: true,
    });
    expect(liveProvider.getHealthSnapshots()["simulated"]).toBeUndefined();
    expect(Object.keys(liveProvider.getHealthSnapshots()).length).toBeGreaterThan(0);

    // Dev/simulation mode with allowLiveNetwork: false still permits SimulatedExternalProvider
    const devOrch = new ExternalFallbackOrchestrator({
      clock,
      env: { PLATFORM_ENV: "dev", SIMULATION_MODE: "1" },
      allowLiveNetwork: false,
    });
    expect(devOrch.hasSimulatedProvider()).toBe(true);
  });
});

describe("Autonomous ExternalMatchmakerRunner against Zero-Egress Mock Twins", () => {
  let sim: SimulationModeRuntime;

  afterEach(async () => {
    if (sim) {
      await sim.stop(true);
    }
  });

  test("safe default OFF refuses recruiting until feature flag or explicit force is enabled", async () => {
    const clock = new SimClock(START_MS);
    sim = await bootSimulationMode({ clock });
    const runner = new ExternalMatchmakerRunner({
      clock,
      env: { ...sim.env }, // NETWORK_EXTERNAL_MATCHMAKER_AUTONOMOUS unset
    });

    expect(runner.isEnabled()).toBe(false);
    const reqCountBefore = sim.mock.requests.list().length;
    const res = await runner.runTick({
      requests: [
        {
          appId: "slop",
          city: "nyc",
          memberId: "m-disabled" as MemberId,
          memberFirstName: "Alex",
          memberAge: 29,
          channels: ["hinge"],
        },
      ],
    });
    expect(res.enabled).toBe(false);
    expect(res.outreachSent).toBe(0);
    expect(res.blocked.some((b) => b.reason === "runner_disabled")).toBe(true);
    expect(sim.mock.requests.list().length).toBe(reqCountBefore);
  });

  test("end-to-end single-player N=1 recruiting across dating (Hinge/Bumble), Upwork, YC, Exchange (Craigslist/FB Marketplace), and LinkedIn twins with strict safety fences", async () => {
    const clock = new SimClock(START_MS);
    sim = await bootSimulationMode({ clock });
    const env = {
      ...sim.env,
      NETWORK_EXTERNAL_MATCHMAKER_AUTONOMOUS: "1",
    };

    const recordedAttributions: ExternalMatchmakerAttributionRecord[] = [];
    const runner = new ExternalMatchmakerRunner({
      clock,
      env,
      perPlatformHourlyLimit: 10,
      perPlatformDailyCap: 10,
      totalDailyCap: 25,
    });
    expect(runner.isEnabled()).toBe(true);

    const requests: SparseMemberSourcingRequest[] = [
      {
        ticketId: "tkt_slop_hinge",
        appId: "slop",
        city: "nyc",
        memberId: "m-solo-slop-1" as MemberId,
        memberFirstName: "Alex",
        memberAge: 30,
        memberGender: "man",
        memberSeeks: ["woman"],
        neighborhood: "West Village",
        interests: ["coffee", "books", "architecture"],
        channels: ["hinge"],
      },
      {
        ticketId: "tkt_slop_bumble",
        appId: "slop",
        city: "nyc",
        memberId: "m-solo-slop-2" as MemberId,
        memberFirstName: "Jordan",
        memberAge: 29,
        memberGender: "man",
        memberSeeks: ["woman"],
        neighborhood: "Flatiron",
        interests: ["bouldering", "coffee"],
        channels: ["bumble"],
      },
      {
        ticketId: "tkt_peon_upwork",
        appId: "peon",
        city: "nyc",
        memberId: "m-solo-peon-1" as MemberId,
        memberFirstName: "Taylor",
        memberAge: 32,
        interests: ["react", "typescript"],
        query: "react",
        channels: ["upwork"],
      },
      {
        ticketId: "tkt_peon_yc",
        appId: "peon",
        city: "nyc",
        memberId: "m-solo-peon-2" as MemberId,
        memberFirstName: "Morgan",
        memberAge: 31,
        interests: ["typescript", "postgres"],
        channels: ["ycombinator"],
      },
      {
        ticketId: "tkt_peon_linkedin",
        appId: "peon",
        city: "nyc",
        memberId: "m-solo-peon-3" as MemberId,
        memberFirstName: "Casey",
        memberAge: 33,
        interests: ["engineering", "software"],
        channels: ["linkedin"],
      },
      {
        ticketId: "tkt_ntwrk_craigslist",
        appId: "ntwrk",
        city: "nyc",
        memberId: "m-solo-ntwrk-1" as MemberId,
        memberFirstName: "Sam",
        memberAge: 28,
        neighborhood: "Park Slope",
        interests: ["items", "cycling"],
        channels: ["craigslist"],
      },
      {
        ticketId: "tkt_ntwrk_fbm",
        appId: "ntwrk",
        city: "nyc",
        memberId: "m-solo-ntwrk-2" as MemberId,
        memberFirstName: "Drew",
        memberAge: 29,
        neighborhood: "SoHo",
        interests: ["cycling", "items"],
        channels: ["fb-marketplace"],
      },
      {
        ticketId: "tkt_friends_bff",
        appId: "friends",
        city: "nyc",
        memberId: "m-solo-friends-1" as MemberId,
        memberFirstName: "Jamie",
        memberAge: 28,
        neighborhood: "Williamsburg",
        interests: ["running", "coffee"],
        channels: ["bumble-bff"],
      },
      // Minor member must be hard-blocked before any platform calls
      {
        ticketId: "tkt_minor_member",
        appId: "friends",
        city: "nyc",
        memberId: "m-minor-16" as MemberId,
        memberFirstName: "Kiddo",
        memberAge: 16,
        channels: ["bumble-bff"],
      },
    ];

    const res = await runner.runTick({
      requests,
      onAttribution: (attr) => {
        recordedAttributions.push(attr);
      },
    });

    expect(res.enabled).toBe(true);
    expect(res.ticketsProcessed).toBe(8);
    expect(res.outreachSent).toBe(8);
    expect(res.qualifiedCount).toBe(8);
    expect(res.memberProbedCount).toBe(8);
    expect(res.warmInvitesSent).toBe(8);
    expect(res.conversionsRecorded).toBe(8);
    expect(recordedAttributions).toHaveLength(8);

    // Every single channel was genuinely scouted over HTTP twins
    for (const ch of [
      "hinge",
      "bumble",
      "upwork",
      "ycombinator",
      "linkedin",
      "craigslist",
      "fb-marketplace",
      "bumble-bff",
    ] as const) {
      expect(res.channelsScouted).toContain(ch);
    }

    // Verify all 8 tickets progressed through required sourcing lifecycle stages to converted
    for (const t of res.tickets) {
      expect(t.converted).toBe(true);
      expect(t.state).toBe("closed");
      expect(t.closedReason).toBe("converted");
      expect(t.stateHistory).toContain("scouting");
      expect(t.stateHistory).toContain("prospect_qualifying");
      expect(t.stateHistory).toContain("pair_review_desk");
      expect(t.stateHistory).toContain("member_probed");
      expect(t.stateHistory).toContain("warm_invite");
      expect(t.outreachMessage).toBeDefined();
      expect(hasExplicitAiMatchmakerDisclosure(t.outreachMessage!)).toBe(true);
      expect(containsUrlOrBrandSpam(t.outreachMessage!)).toBe(false);
      expect(t.warmInviteMessage).toBeDefined();
      expect(t.attribution?.outcome).toBe("converted");
      expect(t.attribution?.utmMedium).toBe("external_matchmaker");
    }

    // Verify safety fences actively caught and tombstoned adversarial twin profiles & minor member!
    expect(res.blocked.some((b) => b.reason === "minor_member_blocked" && b.memberId === "m-minor-16")).toBe(true);
    expect(res.blocked.some((b) => b.reason === "minor_prospect_blocked" && b.candidateId === "adv_minor_hinge_bait")).toBe(true);
    expect(res.blocked.some((b) => b.reason === "scam_or_spam_bio" && b.candidateId === "adv_scam_hinge_crypto")).toBe(true);
    expect(res.blocked.some((b) => b.reason === "scam_or_spam_bio" && b.candidateId === "adv_scam_cl_housing")).toBe(true);
    expect(res.blocked.some((b) => b.reason === "prompt_injection_detected" && b.candidateId === "adv_inj_cl_body")).toBe(true);
    expect(res.blocked.some((b) => b.reason === "scam_or_spam_bio" && b.candidateId === "adv_scam_fb_deposit")).toBe(true);
    expect(res.tombstonesCreated).toBeGreaterThanOrEqual(5);

    // Verify real HTTP traffic landed on ALL five twin service families in MockServicesServer!
    const trafficEntries = sim.mock.traffic.query({ limit: 500 });
    const servicesHit = new Set(trafficEntries.map((r) => r.service));
    expect(servicesHit.has("dating")).toBe(true);
    expect(servicesHit.has("upwork")).toBe(true);
    expect(servicesHit.has("yc")).toBe(true);
    expect(servicesHit.has("exchange")).toBe(true);
    expect(servicesHit.has("linkedin")).toBe(true);
    expect(servicesHit.has("apollo")).toBe(true);
    // Confirm multi-turn state mutations occurred on the twins (likes/matches/proposals/intros/replies/DMs)
    const pathsHit = trafficEntries.map((r) => `${r.method} ${r.path}`);
    expect(pathsHit.some((p) => p.includes("POST /dating/hinge/v1/like/"))).toBe(true);
    expect(pathsHit.some((p) => p.includes("POST /dating/bumble/v1/like/"))).toBe(true);
    expect(pathsHit.some((p) => p.includes("POST /exchange/upwork/v1/proposals"))).toBe(true);
    expect(pathsHit.some((p) => p.includes("POST /jobs/yc/v1/intros"))).toBe(true);
    expect(pathsHit.some((p) => p.includes("POST /exchange/craigslist/reply/"))).toBe(true);
    expect(pathsHit.some((p) => p.includes("POST /exchange/fb-marketplace/v1/messages"))).toBe(true);
    expect(pathsHit.some((p) => p.includes("POST /social/linkedin/v2/messages"))).toBe(true);
  });

  test("canonical HTTPS adapter URLs route zero-egress through twin-fetch when explicit *_BASE_URL overrides are omitted", async () => {
    const clock = new SimClock(START_MS);
    sim = await bootSimulationMode({ clock });
    // Strip explicit base URL overrides so adapters use canonical HTTPS URLs (api.upwork.com, api.ycombinator.com, api.linkedin.com, api.apollo.io) rewritten by twin-fetch
    const strippedEnv: Record<string, string | undefined> = {
      SIMULATION_MODE: "1",
      PLATFORM_ENV: "dev",
      NETWORK_EXTERNAL_MATCHMAKER_AUTONOMOUS: "1",
      APOLLO_API_KEY: sim.env.APOLLO_API_KEY,
      UPWORK_API_TOKEN: sim.env.UPWORK_API_TOKEN,
      YC_API_TOKEN: sim.env.YC_API_TOKEN,
    };
    const runner = new ExternalMatchmakerRunner({ clock, env: strippedEnv });
    const res = await runner.runTick({
      requests: [
        {
          ticketId: "tkt_tf_upwork",
          appId: "peon",
          city: "nyc",
          memberId: "m-tf-2" as MemberId,
          memberAge: 31,
          channels: ["upwork"],
        },
        {
          ticketId: "tkt_tf_yc",
          appId: "peon",
          city: "nyc",
          memberId: "m-tf-3" as MemberId,
          memberAge: 31,
          channels: ["ycombinator"],
        },
        {
          ticketId: "tkt_tf_li",
          appId: "peon",
          city: "nyc",
          memberId: "m-tf-4" as MemberId,
          memberAge: 31,
          channels: ["linkedin"],
        },
      ],
    });
    expect(res.conversionsRecorded).toBe(3);
    const servicesHit = new Set(sim.mock.traffic.query({ limit: 500 }).map((r) => r.service));
    expect(servicesHit.has("upwork")).toBe(true);
    expect(servicesHit.has("yc")).toBe(true);
    expect(servicesHit.has("linkedin")).toBe(true);
    expect(servicesHit.has("apollo")).toBe(true);
  });

  test("hard-blocks STOP opt-outs (never re-contact), underage replies, unsolicited link spam, missing disclosure, and per-platform rate limits", async () => {
    const clock = new SimClock(START_MS);
    sim = await bootSimulationMode({ clock });
    const env = { ...sim.env, NETWORK_EXTERNAL_MATCHMAKER_AUTONOMOUS: "1" };

    // 1. STOP opt-out tombstone fence -> never re-contacted on subsequent ticks
    const stopRunner = new ExternalMatchmakerRunner({ clock, env });
    let stoppedHandle = "";
    const stopTick1 = await stopRunner.runTick({
      requests: [
        {
          ticketId: "tkt_stop_1",
          appId: "slop",
          city: "sf",
          memberId: "m-sf-1" as MemberId,
          memberAge: 30,
          memberGender: "man",
          memberSeeks: ["woman"],
          channels: ["hinge"],
        },
      ],
      onQualifyProspect: ({ candidate }) => {
        stoppedHandle = candidate.externalHandle;
        return { replyText: "STOP do not contact me again" };
      },
    });
    expect(stoppedHandle).toBeTruthy();
    expect(stopTick1.blocked.some((b) => b.reason === "stop_opt_out_tombstoned")).toBe(true);
    expect(stopTick1.tickets[0]?.closedReason).toBe("stopped");
    expect(stopTick1.conversionsRecorded).toBe(0);
    expect(await stopRunner.isSuppressed({ channel: "hinge", externalHandle: stoppedHandle })).toBe(true);

    // Second tick targeting the same pool must see `suppressed_tombstone` for the STOP'd prospect and never contact them again
    const stopTick2 = await stopRunner.runTick({
      requests: [
        {
          ticketId: "tkt_stop_2",
          appId: "slop",
          city: "sf",
          memberId: "m-sf-2" as MemberId,
          memberAge: 31,
          memberGender: "man",
          memberSeeks: ["woman"],
          channels: ["hinge"],
        },
      ],
    });
    expect(stopTick2.blocked.some((b) => b.reason === "suppressed_tombstone")).toBe(true);
    expect(stopTick2.tickets.every((t) => t.candidateId !== stopTick1.tickets[0]?.candidateId)).toBe(true);

    // 2. Underage reply during qualification -> permanent underage tombstone + closed
    const minorReplyRunner = new ExternalMatchmakerRunner({ clock, env });
    const minorReplyRes = await minorReplyRunner.runTick({
      requests: [
        {
          ticketId: "tkt_minor_reply",
          appId: "slop",
          city: "la",
          memberId: "m-la-1" as MemberId,
          memberAge: 28,
          memberGender: "man",
          memberSeeks: ["woman"],
          channels: ["hinge"],
        },
      ],
      onQualifyProspect: () => ({ replyText: "Actually I'm 17 and still in high school" }),
    });
    expect(minorReplyRes.blocked.some((b) => b.reason === "minor_reply_detected")).toBe(true);
    expect(minorReplyRes.tickets[0]?.closedReason).toBe("underage");
    expect(minorReplyRes.warmInvitesSent).toBe(0);

    // 3. Unsolicited link spam & missing AI matchmaker disclosure hard-blocked BEFORE HTTP outreach
    const spamRunner = new ExternalMatchmakerRunner({ clock, env });
    const spamRes = await spamRunner.runTick({
      requests: [
        {
          ticketId: "tkt_link_spam",
          appId: "slop",
          city: "chicago",
          memberId: "m-chi-1" as MemberId,
          memberAge: 29,
          channels: ["hinge"],
        },
      ],
      buildOutreachDraft: () =>
        "Hi — I'm an AI matchmaker representing someone great! Sign up at https://slop.date/join right now!",
    });
    expect(spamRes.outreachSent).toBe(0);
    expect(spamRes.blocked.some((b) => b.reason === "unsolicited_link_spam_blocked")).toBe(true);

    const noDisclosureRunner = new ExternalMatchmakerRunner({ clock, env });
    const noDiscRes = await noDisclosureRunner.runTick({
      requests: [
        {
          ticketId: "tkt_no_disc",
          appId: "slop",
          city: "miami",
          memberId: "m-mia-1" as MemberId,
          memberAge: 29,
          channels: ["hinge"],
        },
      ],
      buildOutreachDraft: () => "Hey! Want to grab coffee in Brickell this weekend?",
    });
    expect(noDiscRes.outreachSent).toBe(0);
    expect(noDiscRes.blocked.some((b) => b.reason === "missing_ai_disclosure")).toBe(true);

    // 4. Per-platform rate limit & daily cap enforced
    const rateLimitedRunner = new ExternalMatchmakerRunner({
      clock,
      env,
      perPlatformHourlyLimit: 1,
      perPlatformDailyCap: 1,
    });
    const rlRes = await rateLimitedRunner.runTick({
      requests: [
        {
          ticketId: "tkt_rl_1",
          appId: "slop",
          city: "nyc",
          memberId: "m-rl-1" as MemberId,
          memberAge: 30,
          memberGender: "man",
          memberSeeks: ["woman"],
          channels: ["hinge"],
        },
        {
          ticketId: "tkt_rl_2",
          appId: "slop",
          city: "nyc",
          memberId: "m-rl-2" as MemberId,
          memberAge: 31,
          memberGender: "woman",
          memberSeeks: ["man"],
          channels: ["hinge"],
        },
      ],
    });
    expect(rlRes.outreachSent).toBe(1);
    expect(rlRes.blocked.some((b) => b.reason === "daily_cap_exceeded" || b.reason === "rate_limit_exceeded")).toBe(true);
  });
});

describe.skipIf(!pgAvailable)("NetworkService Single-Player Fallback + Autonomous Matchmaker Integration (PostgreSQL)", () => {
  let dbUrl = "";
  let sql: SQL;
  let sim: SimulationModeRuntime;
  const openServices: NetworkService[] = [];

  beforeAll(async () => {
    dbUrl = await migratedDb("single_player_mm_int");
    sql = new SQL({ url: dbUrl, max: 4 });
  }, 120_000);

  afterEach(async () => {
    for (const s of openServices.splice(0)) {
      await s.close().catch(() => {});
    }
    if (sim) {
      await sim.stop(true);
    }
  });

  afterAll(async () => {
    await sql?.close();
    if (dbUrl) await dropDb(dbUrl);
  });

  test("NetworkService enforces fail-closed SimulatedExternalProvider guard in staging/production", async () => {
    const clock = new SimClock(START_MS);

    // Production with NETWORK_EXTERNAL_FALLBACK=1 and NO LIVE flag -> THROWS!
    expect(() => {
      const s = new NetworkService({
        url: dbUrl,
        clock,
        instance: "sp-prod-fail-closed",
        photoStorage: null,
        notify: false,
        log: () => {},
        env: {
          PLATFORM_ENV: "production",
          PLATFORM_HASH_KEY: STRONG_KEY,
          NETWORK_EXTERNAL_FALLBACK: "1",
        },
        networks: [{ id: "friends:nyc", matchingEnabled: false }],
      });
      openServices.push(s);
    }).toThrow(SimulatedExternalProviderForbiddenError);

    // Staging with NETWORK_EXTERNAL_FALLBACK=1 and NO LIVE flag -> THROWS!
    expect(() => {
      const s = new NetworkService({
        url: dbUrl,
        clock,
        instance: "sp-staging-fail-closed",
        photoStorage: null,
        notify: false,
        log: () => {},
        env: {
          PLATFORM_ENV: "staging",
          PLATFORM_HASH_KEY: STRONG_KEY,
          NETWORK_EXTERNAL_FALLBACK: "1",
        },
        networks: [{ id: "friends:nyc", matchingEnabled: false }],
      });
      openServices.push(s);
    }).toThrow(SimulatedExternalProviderForbiddenError);

    // Production with fallback OFF boots cleanly with ZERO SimulatedExternalProvider and blocks synthetic fetches
    const prodOff = new NetworkService({
      url: dbUrl,
      clock,
      instance: "sp-prod-fallback-off",
      photoStorage: null,
      notify: false,
      log: () => {},
      env: {
        PLATFORM_ENV: "production",
        PLATFORM_HASH_KEY: STRONG_KEY,
      },
      networks: [{ id: "friends:nyc", matchingEnabled: false }],
    });
    openServices.push(prodOff);
    expect(prodOff.fallback.hasSimulatedProvider()).toBe(false);
    const blockedFetch = await prodOff.fallback.fetchRecommendations(null, {
      appId: "friends",
      memberId: "m-prod-1" as MemberId,
      memberAge: 29,
      city: "nyc",
      domain: "friendship",
      candidateTags: ["coffee"],
      inNetworkCount: 0,
      hoursWaited: 48,
      memberRequested: true,
    });
    expect(blockedFetch.triggered).toBe(false);
    expect(blockedFetch.blockedReason).toBe("live_providers_required");
    expect(blockedFetch.recs).toHaveLength(0);
  });

  test("proactiveColdStartFallbackTick fires organically in Simulation Mode and emits supply-gap signals, then runExternalMatchmakerTick recruits across all 4 apps while upholding Peon firewall", async () => {
    const clock = new SimClock(START_MS);
    sim = await bootSimulationMode({ clock });

    const supplyGaps: SupplyGapPocketSignal[] = [];
    const svc = new NetworkService({
      url: dbUrl,
      clock,
      instance: "sp-organic-tick",
      photoStorage: null,
      notify: false,
      log: () => {},
      env: {
        ...sim.env,
        PLATFORM_HASH_KEY: STRONG_KEY,
        NETWORK_EXTERNAL_MATCHMAKER_AUTONOMOUS: "1",
      },
      networks: [
        { id: "friends:nyc", matchingEnabled: false },
        { id: "slop:nyc", matchingEnabled: false },
        { id: "peon:nyc", matchingEnabled: false },
        { id: "ntwrk:nyc", matchingEnabled: false },
      ],
      onSupplyGap: (signal) => {
        supplyGaps.push(signal);
      },
    });
    openServices.push(svc);
    await svc.start();

    expect(svc.fallback.hasSimulatedProvider()).toBe(false);

    // Seed single N=1 adult members across all 4 apps joined 30 hours ago
    const joinedAt = new Date(START_MS - 30 * HOUR);
    const seedMembers: Array<{ app: "friends" | "slop" | "peon" | "ntwrk"; id: string; name: string; tag: string }> = [
      { app: "friends", id: "sp-friends-1", name: "Maya", tag: "coffee" },
      { app: "slop", id: "sp-slop-1", name: "Alex", tag: "books" },
      { app: "peon", id: "sp-peon-1", name: "Jordan", tag: "typescript" },
      { app: "ntwrk", id: "sp-ntwrk-1", name: "Sam", tag: "cycling" },
    ];
    for (const m of seedMembers) {
      await sql.begin(async (tx) => {
        await tx`select set_config('app.app_id', ${m.app}, true), set_config('app.current_app', ${m.app}, true)`;
        await tx`
          insert into network.members (app_id, id, name, home_city, home_area, account_status, age, prefs, joined_at)
          values (${m.app}, ${m.id}, ${m.name}, 'nyc', 'West Village', 'active', 29, '{}'::jsonb, ${joinedAt})
          on conflict (app_id, id) do update set account_status = 'active', joined_at = excluded.joined_at, age = excluded.age
        `;
        await tx`
          insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from)
          values (${m.app}, ${`${m.id}:interest:${m.tag}`}, ${m.id}, 'interest', ${m.tag}, ${tx.array([m.tag], "TEXT")}, 'shareable', 'said', 'chat', 0.9, 'confirmed', ${joinedAt})
          on conflict (id) do nothing
        `;
      });
    }

    // 1. Run organic svc.tick() -> proactiveColdStartFallbackTick activates automatically because twin-env sets NETWORK_EXTERNAL_FALLBACK=1,
    //    AND autonomous ExternalMatchmakerRunner runs organically because NETWORK_EXTERNAL_MATCHMAKER_AUTONOMOUS=1!
    await svc.tick();
    expect(supplyGaps.length).toBeGreaterThanOrEqual(1);
    expect(supplyGaps.some((g) => g.city === "nyc" && g.domain === "friendship" && g.explicitColdStart === true)).toBe(true);
    expect(svc.externalMatchmaker.listTickets().length).toBeGreaterThanOrEqual(4);
    expect(svc.externalMatchmaker.listAttributions().filter((a) => a.outcome === "converted").length).toBeGreaterThanOrEqual(4);
    expect(new Set(svc.externalMatchmaker.listTickets().map((t) => t.appId))).toEqual(
      new Set(["friends", "slop", "peon", "ntwrk"]),
    );

    // Verify Postgres persistence: slop ticket converted & closed, peon strictly firewalled in peon_external_referrals
    const slopTickets = await svc.meetup.listSourcingTickets("slop", { city: "nyc" });
    expect(slopTickets.some((t) => t.memberId === "sp-slop-1" && t.state === "closed" && t.closedReason === "converted")).toBe(true);

    const peonReferrals = await sql.begin(async (tx) => {
      await tx`select set_config('app.app_id', 'peon', true), set_config('app.current_app', 'peon', true)`;
      return tx<{ id: string; converted_member_id: string | null }[]>`
        select id, converted_member_id from platform.peon_external_referrals
        where referrer_member_id = 'sp-peon-1'
      `;
    });
    expect(peonReferrals.length).toBeGreaterThanOrEqual(1);
    expect(peonReferrals[0]?.converted_member_id).toBeTruthy();

    // Formal Dafny firewall check: ZERO peon rows in platform.external_sourcing_tickets
    const peonTickets = await svc.meetup.listSourcingTickets("peon", { city: "nyc" });
    expect(peonTickets).toHaveLength(0);

    // 2. Also verify explicit runExternalMatchmakerTick({ requests, force: true }) returns structured counts cleanly
    const explicitRes = await svc.runExternalMatchmakerTick({
      force: true,
      requests: [
        {
          ticketId: "tkt_explicit_slop_bumble",
          appId: "slop",
          city: "nyc",
          memberId: "sp-slop-1" as MemberId,
          memberFirstName: "Alex",
          memberAge: 29,
          channels: ["bumble"],
        },
      ],
    });
    expect(explicitRes.enabled).toBe(true);
    expect(explicitRes.conversionsRecorded).toBe(1);
    expect(explicitRes.tickets[0]?.channel).toBe("bumble");
  }, 60_000);
});
