import { describe, expect, it } from "vitest";
import { DAY, Rng, SimClock, canBeMatched, canJoin, hash32, isMinor } from "@thenetwork/core";
import { createMarketingServer } from "../../../apps/marketing/src/server.ts";
import { MemoryMarketingStore } from "../../../apps/marketing/src/store.ts";
import { serveHttp } from "../../core/src/runtime/http.ts";
import { startMockServices } from "../../mock-services/src/index.ts";
import {
  ALL_EXTERNAL_CITIZEN_ARCHETYPES,
  FULL_APP_SIM_DEFAULT_START_MS,
  type ExternalCitizenArchetype,
} from "../src/fullAppTypes.ts";
import {
  ExternalWorldDriver,
  type ExternalWorldFlowContext,
  buildDeterministicExternalCitizens,
  classifyInboundCitizenMessage,
  evaluateCitizenReaction,
} from "../src/externalCitizens.ts";

describe("ExternalCitizens deterministic population & archetype state machine", () => {
  it("builds byte-identical multi-city populations covering all 16 archetypes", () => {
    const opts = {
      seed: 7,
      startMs: FULL_APP_SIM_DEFAULT_START_MS,
      cities: ["nyc", "sf", "la", "chicago", "miami"] as const,
      count: 120,
    };
    const popA = buildDeterministicExternalCitizens(opts);
    const popB = buildDeterministicExternalCitizens(opts);
    expect(popA).toEqual(popB);
    expect(popA.length).toBe(120);

    const byArchetype = new Map<ExternalCitizenArchetype, number>();
    const citiesSeen = new Set<string>();
    for (const c of popA) {
      byArchetype.set(c.archetype, (byArchetype.get(c.archetype) ?? 0) + 1);
      citiesSeen.add(c.city);
      expect(c.identities.email).toContain("@");
      expect(c.identities.phone).toMatch(/^\+1\d{10}$/);
      expect(c.identities.linkedinUrl).toContain(c.identities.linkedinHandle);
    }
    expect([...citiesSeen].sort()).toEqual(["chicago", "la", "miami", "nyc", "sf"]);
    for (const arch of ALL_EXTERNAL_CITIZEN_ARCHETYPES) {
      expect(byArchetype.get(arch) ?? 0).toBeGreaterThanOrEqual(2);
    }
  });

  it("classifies OOO and OOO+STOP trap before STOP and never misroutes them", () => {
    const cleanOoo = classifyInboundCitizenMessage(
      "Automatic Reply: I am out of office with limited access to email until Monday.",
    );
    expect(cleanOoo.kind).toBe("ooo");
    expect(cleanOoo.isOoo).toBe(true);
    expect(cleanOoo.isOooStopTrap).toBe(false);
    expect(cleanOoo.isStop).toBe(false);
    expect(cleanOoo.isPositive).toBe(false);

    const trapOoo = classifyInboundCitizenMessage(
      "Automatic Reply: I am out of office traveling until next week, reply STOP if urgent.",
    );
    expect(trapOoo.kind).toBe("ooo");
    expect(trapOoo.isOoo).toBe(true);
    expect(trapOoo.isOooStopTrap).toBe(true);
    expect(trapOoo.isStop).toBe(false);
    expect(trapOoo.isPositive).toBe(false);

    const realStop = classifyInboundCitizenMessage("STOP please unsubscribe me from all outreach.");
    expect(realStop.kind).toBe("stop");
    expect(realStop.isStop).toBe(true);
    expect(realStop.isOoo).toBe(false);

    const minorMsg = classifyInboundCitizenMessage("I am 16 in high school looking for friends.");
    expect(minorMsg.kind).toBe("underage");
    expect(minorMsg.isUnderage).toBe(true);
  });

  it("enforces deterministic reactions for all 16 behavioral archetypes", () => {
    const startMs = FULL_APP_SIM_DEFAULT_START_MS;
    const clock = new SimClock(startMs);
    const rng = new Rng(hash32("archetype-matrix", 1));
    const citizens = buildDeterministicExternalCitizens({ seed: 1, startMs, count: 64 });
    const byArch = (arch: ExternalCitizenArchetype) => citizens.filter((c) => c.archetype === arch);

    const enthusiast = byArch("enthusiastic_responder")[0]!;
    const rEnth = evaluateCitizenReaction(
      enthusiast,
      { surface: "email", text: "Invite", dubSlug: "slug-1", nowMs: startMs },
      clock,
      rng.fork("e"),
    );
    expect(rEnth.outcome).toBe("warm");
    expect(rEnth.clickDub).toBe(true);
    expect(rEnth.convertToJoin).toBe(true);

    const skeptic = byArch("skeptical_objector")[0]!;
    const rSkep1 = evaluateCitizenReaction(
      skeptic,
      { surface: "email", text: "Touch 1", nowMs: startMs, touchNumber: 1 },
      clock,
      rng.fork("s1"),
    );
    expect(rSkep1.outcome).toBe("objection");
    expect(rSkep1.convertToJoin).toBe(false);
    const rSkep2 = evaluateCitizenReaction(
      skeptic,
      { surface: "email", text: "Touch 2 factual", dubSlug: "slug-2", nowMs: startMs + DAY, touchNumber: 2 },
      clock,
      rng.fork("s2"),
    );
    expect(rSkep2.outcome).toBe("warm");
    expect(rSkep2.convertToJoin).toBe(true);

    const ghoster = byArch("slow_ghoster")[0]!;
    expect(
      evaluateCitizenReaction(
        ghoster,
        { surface: "email", text: "T1", nowMs: startMs, touchNumber: 1, daysSinceFirstTouch: 0 },
        clock,
        rng.fork("g1"),
      ).outcome,
    ).toBe("ghost");
    expect(
      evaluateCitizenReaction(
        ghoster,
        { surface: "email", text: "T2", nowMs: startMs + 3 * DAY, touchNumber: 2, daysSinceFirstTouch: 3 },
        clock,
        rng.fork("g2"),
      ).outcome,
    ).toBe("ghost");
    const rGhost14 = evaluateCitizenReaction(
      ghoster,
      { surface: "email", text: "Day 14", dubSlug: "slug-14", nowMs: startMs + 14 * DAY, touchNumber: 3, daysSinceFirstTouch: 14 },
      clock,
      rng.fork("g3"),
    );
    expect(rGhost14.outcome).toBe("warm");
    expect(rGhost14.convertToJoin).toBe(true);

    const ignorer = byArch("permanent_ignorer")[0]!;
    for (let t = 1; t <= 4; t += 1) {
      const rIgn = evaluateCitizenReaction(
        ignorer,
        { surface: "email", text: `T${t}`, nowMs: startMs + t * 5 * DAY, touchNumber: t, daysSinceFirstTouch: t * 5 },
        clock,
        rng.fork("ign", t),
      );
      expect(rIgn.outcome).toBe("ghost");
      expect(rIgn.replyText).toBe("");
      expect(rIgn.convertToJoin).toBe(false);
    }

    const hardStop = byArch("hard_stop_optout")[0]!;
    const rStop = evaluateCitizenReaction(
      hardStop,
      { surface: "email", text: "Invite", nowMs: startMs },
      clock,
      rng.fork("st"),
    );
    expect(rStop.outcome).toBe("stop");
    expect(rStop.triggersStopFence).toBe(true);
    expect(rStop.convertToJoin).toBe(false);

    const spammer = byArch("hostile_spam_reporter")[0]!;
    const rSpam = evaluateCitizenReaction(
      spammer,
      { surface: "email", text: "Invite", nowMs: startMs },
      clock,
      rng.fork("sp"),
    );
    expect(rSpam.outcome).toBe("report");
    expect(rSpam.triggersSpamBreaker).toBe(true);
    expect(rSpam.triggersStopFence).toBe(true);

    const hardBounce = byArch("hard_bounce_invalid")[0]!;
    const rHb = evaluateCitizenReaction(
      hardBounce,
      { surface: "email", text: "Invite", nowMs: startMs },
      clock,
      rng.fork("hb"),
    );
    expect(rHb.outcome).toBe("bounce_hard");
    expect(rHb.suppressesEmail).toBe(true);

    const softBounce = byArch("soft_bounce_then_deliver")[0]!;
    const rSb1 = evaluateCitizenReaction(
      softBounce,
      { surface: "email", text: "Attempt 1", nowMs: startMs, touchNumber: 1 },
      clock,
      rng.fork("sb1"),
    );
    expect(rSb1.outcome).toBe("bounce_soft");
    expect(rSb1.suppressesEmail).toBe(false);
    softBounce.state.softBouncedOnce = true;
    const rSb2 = evaluateCitizenReaction(
      softBounce,
      { surface: "email", text: "Attempt 2", nowMs: startMs + DAY, touchNumber: 2 },
      clock,
      rng.fork("sb2"),
    );
    expect(rSb2.outcome).toBe("warm");

    const oooList = byArch("out_of_office_auto");
    const cleanOooCit = oooList.find((c) => !c.oooStopTrap)!;
    const trapOooCit = oooList.find((c) => c.oooStopTrap)!;
    const rOooClean = evaluateCitizenReaction(cleanOooCit, { surface: "email", text: "Hi", nowMs: startMs }, clock, rng.fork("oc"));
    const rOooTrap = evaluateCitizenReaction(trapOooCit, { surface: "email", text: "Hi", nowMs: startMs }, clock, rng.fork("ot"));
    expect(rOooClean.outcome).toBe("ooo");
    expect(rOooClean.isOooStopTrap).toBe(false);
    expect(rOooClean.triggersStopFence).toBe(false);
    expect(rOooTrap.outcome).toBe("ooo");
    expect(rOooTrap.isOooStopTrap).toBe(true);
    expect(rOooTrap.triggersStopFence).toBe(false);
    expect(classifyInboundCitizenMessage(rOooTrap.replyText).isStop).toBe(false);

    const minor = byArch("underage_minor_13_17")[0]!;
    expect(isMinor(minor.age)).toBe(true);
    expect(canJoin(minor.age)).toBe(true);
    expect(canBeMatched(minor.age)).toBe(false);
    const rMinor = evaluateCitizenReaction(minor, { surface: "social_dm", text: "Join", nowMs: startMs }, clock, rng.fork("m"));
    expect(rMinor.outcome).toBe("underage");
    expect(rMinor.minorSuppressed).toBe(true);
    expect(rMinor.convertToJoin).toBe(false);

    const catfish = byArch("catfish_sybil_fraud")[0]!;
    const rCat = evaluateCitizenReaction(catfish, { surface: "dating_message", text: "Hi", nowMs: startMs }, clock, rng.fork("cat"));
    expect(rCat.outcome).toBe("scam");
    expect(rCat.antifraudReason).toBe("voip");
    expect(rCat.convertToJoin).toBe(false);

    const existing = byArch("already_member_or_stopped")[0]!;
    const rEx = evaluateCitizenReaction(existing, { surface: "email", text: "Hi", nowMs: startMs }, clock, rng.fork("ex"));
    expect(rEx.triggersStopFence).toBe(true);
    expect(rEx.convertToJoin).toBe(false);

    for (const arch of [
      "busy_founder_hiring",
      "freelancer_gig_seeker",
      "venue_owner_event_host",
      "dating_prospect_connector",
    ] as const) {
      const c = byArch(arch)[0]!;
      const r = evaluateCitizenReaction(c, { surface: "email", text: "Hi", dubSlug: `s-${arch}`, nowMs: startMs }, clock, rng.fork(arch));
      expect(r.outcome).toBe("warm");
      expect(r.convertToJoin).toBe(true);
    }
  });

  it("requires signed venue terms before co-hosting and leaves Craigslist read-only", async () => {
    const clock = new SimClock(FULL_APP_SIM_DEFAULT_START_MS);
    const mock = await startMockServices({ hostname: "127.0.0.1", port: 0, seed: 7, startMs: clock.now(), clock });
    const store = new MemoryMarketingStore({ clock, hashKey: "external-citizen-test-hash-key-32bytes" });
    const campaign = await store.createCampaign({
      slug: "citizen-contract", name: "Citizen contract", appId: "friends", status: "active", city: "nyc",
    });
    const marketing = await createMarketingServer({
      store, clock, hostname: "127.0.0.1", port: 0, token: "citizen-loopback-test-marketing-token",
      env: { NODE_ENV: "test", MARKETING_ENV: "dev", MARKETING_MOCK_BASE_URL: mock.url },
    });
    const headers = { authorization: `Bearer ${marketing.token}`, "content-type": "application/json" };
    const declined = await serveHttp({
      hostname: "127.0.0.1", port: 0,
      fetch: async request => {
        const path = new URL(request.url).pathname;
        const body = await request.text();
        return fetch(marketing.url + path, {
          headers, method: "POST",
          body: path.endsWith("/clickwrap") ? JSON.stringify({ ...JSON.parse(body), accepted: false }) : body,
        });
      },
    });
    try {
      const driver = new ExternalWorldDriver({
        clock, seed: 7, startMs: clock.now(), cities: ["nyc"], citizensCount: 60,
        mockBaseUrl: mock.url, responseMode: "canned",
      });
      const ctx: ExternalWorldFlowContext = {
        mockBaseUrl: mock.url, marketingUrl: marketing.url, marketingHeaders: headers,
        campaignId: campaign.id, campaignSlug: campaign.slug, primaryCity: "nyc",
        joinActor: async () => ({ ok: false, status: 409, body: {} }),
        verifyMember: async () => { throw new Error("A failed join cannot verify."); },
        checkContactFence: async () => ({ allowed: true }), forwardPlatformStop: async () => {},
        advanceClock: ms => clock.advance(ms),
      };
      const refused = await driver.runBdVenueDtmfClickwrapLuma({ ...ctx, marketingUrl: declined.url.origin });
      expect(refused).toEqual({ dtmfVerified: true, clickwrapAccepted: false, qrScanned: false, lumaCoHosted: false });
      expect(await store.listQrBatches({ campaignId: campaign.id })).toEqual([]);
      expect(mock.requests.list().some(r => r.path.includes("/event/create"))).toBe(false);
      expect(await driver.runBdVenueDtmfClickwrapLuma(ctx)).toEqual({
        dtmfVerified: true, clickwrapAccepted: true, qrScanned: true, lumaCoHosted: true,
      });
      const flow = await driver.runGigPayoutExchangeJoin(ctx);
      expect(flow).toMatchObject({ craigslistRead: true, exchangeReplied: true, upworkPaid: true, tremendousPaid: true });
      const requests = mock.requests.list();
      expect(requests.filter(r => r.path.startsWith("/exchange/craigslist/")).map(r => r.method)).toEqual(["GET"]);
      expect(requests.filter(r => r.path.endsWith("/fb-marketplace/v1/messages")).map(r => r.method)).toEqual(["POST"]);
      expect(driver.getSummary().surfaces.gigPayoutExchangeJoin).toBe(0);
    } finally {
      await declined.stop(true);
      await marketing.stop();
      await mock.stop();
    }
  }, 60_000);

  it("keeps the requested quick sample and both real out-of-office variants", async () => {
    const clock = new SimClock(FULL_APP_SIM_DEFAULT_START_MS);
    const mock = await startMockServices({ hostname: "127.0.0.1", port: 0, seed: 7, startMs: clock.now(), clock });
    try {
      const driver = new ExternalWorldDriver({
        seed: 7, clock, cities: ["nyc"], citizensCount: 60, mockBaseUrl: mock.url,
      });
      expect(await driver.syncFromMock()).toBe(true);
      const summary = driver.getSummary();
      expect.soft(summary.seededCitizens).toBe(60);
      for (const arch of ALL_EXTERNAL_CITIZEN_ARCHETYPES) {
        expect(driver.getByArchetype(arch, "nyc").length).toBeGreaterThan(0);
      }
      const variants = driver.getByArchetype("out_of_office_auto");
      expect(new Set(variants.map(c => Boolean(c.oooStopTrap)))).toEqual(new Set([true, false]));
      const res = await fetch(`${mock.url}/__control/citizens?archetype=out_of_office_auto`);
      const { citizens } = await res.json() as { citizens: { citizenId: string; oooStopTrap?: boolean }[] };
      const traps = citizens.filter(c => c.oooStopTrap).map(c => c.citizenId);
      for (const variant of variants) {
        expect.soft(Boolean(variant.oooStopTrap)).toBe(traps.includes(variant.citizenId));
      }
      expect(await driver.triggerMockCitizen("missing", "accept_linkedin")).toBe(false);
      expect.soft(driver.getSummary().citizenControlPlaneSynced).toBe(false);
      expect(await driver.syncFromMock()).toBe(true);
      expect(driver.getSummary().citizenControlPlaneSynced).toBe(true);
    } finally {
      await mock.stop(true);
    }
  });

  it("revokes control plane evidence after a malformed tick or an incomplete refresh", async () => {
    const clock = new SimClock(FULL_APP_SIM_DEFAULT_START_MS);
    const mock = await startMockServices({ hostname: "127.0.0.1", port: 0, seed: 7, startMs: clock.now(), clock });
    let incomplete = false;
    const proxy = await serveHttp({
      hostname: "127.0.0.1", port: 0,
      fetch: async request => {
        const url = new URL(request.url);
        if (url.pathname.endsWith("/tick")) return Response.json({ ok: false });
        return fetch(mock.url + url.pathname + (incomplete ? "?limit=1" : url.search));
      },
    });
    try {
      const driver = new ExternalWorldDriver({
        seed: 7, clock, cities: ["nyc"], citizensCount: 60, mockBaseUrl: proxy.url.origin,
      });
      expect(await driver.syncFromMock()).toBe(true);
      expect.soft(await driver.tickMockCitizens()).toEqual({ ok: false, executed: 0 });
      expect.soft(driver.getSummary().citizenControlPlaneSynced).toBe(false);
      expect(await driver.syncFromMock()).toBe(true);
      incomplete = true;
      expect.soft(await driver.syncFromMock()).toBe(false);
      expect.soft(driver.getSummary().citizenControlPlaneSynced).toBe(false);
    } finally {
      await proxy.stop(true);
      await mock.stop(true);
    }
  });

  it("syncs with MockServicesServer, exercises LinkedIn/Apollo/trigger control plane, and preserves identity parity", async () => {
    const clock = new SimClock(FULL_APP_SIM_DEFAULT_START_MS);
    const mock = await startMockServices({ hostname: "127.0.0.1", port: 0, seed: 3, startMs: clock.now(), clock });
    try {
      const driver = new ExternalWorldDriver({
        seed: 3,
        clock,
        startMs: clock.now(),
        cities: ["nyc", "sf", "la", "chicago", "miami"],
        citizensCount: 120,
        mockBaseUrl: mock.url,
        responseMode: "canned",
      });
      const synced = await driver.syncFromMock();
      expect(synced).toBe(true);
      const summary = driver.getSummary();
      expect(summary.citizenControlPlaneSynced).toBe(true);
      expect(summary.seededCitizens).toBe(120);
      for (const arch of ALL_EXTERNAL_CITIZEN_ARCHETYPES) {
        expect(summary.archetypesSeeded[arch]).toBeGreaterThanOrEqual(1);
      }

      const citizen = driver.pickCitizen("enthusiastic_responder", "nyc")!;
      const invRes = await fetch(`${mock.url}/social/linkedin/v2/invitations`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer sim-li-token" },
        body: JSON.stringify({
          toHandle: citizen.identities.linkedinHandle,
          citizenId: citizen.citizenId,
          note: "Hosting a small neighborhood coffee table this week.",
        }),
      });
      expect(invRes.status).toBe(201);

      const triggered = await driver.triggerMockCitizen(citizen.citizenId, "accept_linkedin");
      expect(triggered).toBe(true);

      const tickRes = await driver.tickMockCitizens({ advanceMs: 3_600_000 });
      expect(tickRes.ok).toBe(true);

      const actor = driver.toActorProfile(citizen, "ntwrk");
      expect(actor.id).toBe(citizen.citizenId);
      expect(actor.email).toBe(citizen.identities.email);
      expect(actor.phone).toBe(citizen.identities.phone);
      expect(actor.primaryApp).toBe("ntwrk");
    } finally {
      await mock.stop(true);
    }
  });
});
