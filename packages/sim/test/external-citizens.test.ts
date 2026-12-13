import http from "node:http";
import { describe, expect, it } from "vitest";
import { DAY, Rng, SimClock, canBeMatched, canJoin, hash32, isMinor } from "@thenetwork/core";
import { startMockServices } from "../../mock-services/src/index.ts";
import {
  ALL_EXTERNAL_CITIZEN_ARCHETYPES,
  FULL_APP_SIM_DEFAULT_START_MS,
  type ExternalCitizenArchetype,
} from "../src/fullAppTypes.ts";
import {
  ExternalWorldDriver,
  buildDeterministicExternalCitizens,
  classifyInboundCitizenMessage,
  evaluateCitizenReaction,
  type ExternalWorldFlowContext,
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
      expect(summary.seededCitizens).toBeGreaterThanOrEqual(120);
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

  it("does not count a minor as suppressed when the marketing intake errors", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = String(typeof input === "string" ? input : (input as Request).url);
      if (url.startsWith("https://api.resend.com/")) {
        return new Response(JSON.stringify({ error: "stubbed-unauthorized" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
      return realFetch(input, init);
    }) as typeof fetch;
    try {
      let intakeStatus = 500;
      let intakeBody: unknown = { error: "boom" };
      const mkt = http.createServer((req, res) => {
        if (req.method === "POST" && req.url === "/api/intake/score") {
          res.writeHead(intakeStatus, { "content-type": "application/json" });
          res.end(JSON.stringify(intakeBody));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise<void>((r) => mkt.listen(0, "127.0.0.1", () => r()));
      const mktUrl = `http://127.0.0.1:${(mkt.address() as { port: number }).port}`;
      try {
        const runCase = async () => {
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
            await driver.syncFromMock();
            const ctx: ExternalWorldFlowContext = {
              mockBaseUrl: mock.url,
              marketingUrl: mktUrl,
              marketingHeaders: { "content-type": "application/json" },
              campaignId: "camp-test",
              campaignSlug: "test",
              primaryCity: "nyc",
              joinActor: async () => ({ ok: false, status: 0, body: {} }),
              verifyMember: async () => {},
              checkContactFence: async () => ({ allowed: false }),
              forwardPlatformStop: async () => {},
              advanceClock: (ms) => {
                if (ms > 0) clock.advance(ms);
              },
            };
            await driver.runNegativeAndEdgeCaseFlows(ctx);
            const summary = driver.getSummary();
            return {
              suppressed: summary.edgeCases.minorMarketingSuppressed,
              contacts: driver.violations.minorMarketingContacts,
            };
          } finally {
            await mock.stop(true);
          }
        };

        intakeStatus = 500;
        intakeBody = { error: "boom" };
        const errored = await runCase();
        expect(errored.suppressed).toBe(0);
        expect(errored.contacts).toBe(1);

        intakeStatus = 403;
        intakeBody = { qualified: false, isMinorSignal: true, qualityScore: 0 };
        const rejected = await runCase();
        expect(rejected.suppressed).toBe(1);
        expect(rejected.contacts).toBe(0);
      } finally {
        mkt.close();
      }
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
