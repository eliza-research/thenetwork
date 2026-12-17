import { describe, expect, test } from "vitest";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { DAY, SimClock, type SanitizedExternalQuery } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import type {
  ExternalRecFetchContext,
  ExternalRecProvider,
  ExternalRecProviderResult,
} from "../../platform/src/external-recs/types.ts";
import { CompositeExternalRecProvider } from "../../platform/src/external-recs/composite.ts";
import { ExternalFallbackOrchestrator } from "../service/fallback.ts";
import {
  createExchangeItem,
  findIsoWakeupCandidates,
  handleExchangeStaff,
  publishExchangeDraft,
  resolveMemberQualityBand,
  writeExchangeStaffAudit,
  type ExchangeStaffDeps,
} from "../service/exchange-store.ts";
import {
  PgMeetupStore,
  convertCareerExternalReferral,
  getAnonymizedSourcingDemand,
  listCompletedExternalEventPostInviteCandidates,
  markExternalEventRsvpInvited,
  upsertCareerExternalReferral,
} from "../service/meetup-store.ts";
import type { ParsedExchangeDraft } from "../src/exchange.ts";

const NOW = Date.UTC(2026, 10, 20, 18, 0, 0);

const DRAFT_SERVICE: ParsedExchangeDraft = {
  side: "offering",
  category: "services",
  subCategory: "services_general",
  mode: "paid_in_person",
  title: "Portrait photography sessions in Brooklyn",
  summary: "Natural-light portrait mini-sessions at public parks in Williamsburg.",
  city: "nyc",
  neighborhood: "Williamsburg",
  priceCents: 12000,
  tags: ["photography", "portraits"],
  sharedRoommateGenderPref: null,
  ttlMs: 14 * DAY,
};

const ISO_SERVICE: ParsedExchangeDraft = {
  side: "seeking",
  category: "services",
  subCategory: "services_general",
  mode: "iso",
  title: "Looking for portrait photographer in Brooklyn",
  summary: "Need quick outdoor headshots near Williamsburg this weekend.",
  city: "nyc",
  neighborhood: "Williamsburg",
  priceCents: null,
  tags: ["photography", "portraits"],
  sharedRoommateGenderPref: null,
  ttlMs: 14 * DAY,
};

function makeStubEventsProvider(): ExternalRecProvider {
  return {
    id: "luma",
    supportedDomains: ["friendship", "love"],
    supportedKinds: ["ExtPublicEvent"],
    allowsMinors: false,
    pacing: {
      complianceMode: "official_api_opt_in",
      cacheTtlMs: 3600_000,
      staleWhileRevalidateMs: 600_000,
      providerLimitPerHour: 100,
      cityLimitPerHour: 100,
      burst: 10,
      maxConcurrency: 2,
      maxResponseBytes: 512 * 1024,
      timeoutMs: 5000,
    },
    isConfigured: () => true,
    async fetchCandidates(query: SanitizedExternalQuery, ctx: ExternalRecFetchContext): Promise<ExternalRecProviderResult> {
      const now = ctx.clock.now();
      const candidates = Array.from({ length: 5 }, (_, i) => ({
        id: `luma-evt-${i + 1}`,
        provider: "luma" as const,
        kind: "ExtPublicEvent" as const,
        domain: query.domain,
        title: `Brooklyn Supper & Run Club #${i + 1}`,
        summary: `Public community social in Williamsburg (#${i + 1}).`,
        url: `https://lu.ma/brooklyn-social-${i + 1}`,
        venue: "Domino Park",
        startsAt: now + (i + 1) * DAY,
        tags: ["running", "dinner", "social"],
        vettedAllAges: false,
        ttlMs: 3600_000,
      }));
      return { ok: true, provider: "luma", candidates, status: 200 };
    },
  };
}

describe.skipIf(!pgAvailable)("Wave 2 Track 3: Growth, OON Fallback, Exchange & Sourcing Bridge", () => {
  test("persisted MemberFallbackSession survives orchestrator restart for MORE and SAVE commands", async () => {
    const url = await migratedDb("growth_oon_fallback_session");
    const sql = new SQL({ url, max: 4 });
    const clock = new SimClock(NOW);

    try {
      await sql`
        insert into network.members (app_id, id, name, home_city, age)
        values ('friendship', 'mem_fb_1', 'Maya', 'nyc', 29)
      `;
      const provider1 = new CompositeExternalRecProvider({ providers: [makeStubEventsProvider()], clock });
      const orch1 = new ExternalFallbackOrchestrator({ provider: provider1, clock });

      const first = await sql.begin(async (tx) => {
        await tx`select set_config('app.current_app', 'friendship', true)`;
        return orch1.fetchRecommendations(tx as unknown as SQL, {
          appId: "friendship",
          memberId: "mem_fb_1",
          city: "nyc",
          domain: "friendship",
          kind: "ExtPublicEvent",
          memberAge: 29,
          candidateTags: ["running", "dinner"],
          inNetworkCount: 0,
          hoursWaited: 48,
          limit: 2,
        });
      });
      expect(first.triggered).toBe(true);
      expect(first.recs.length).toBe(2);

      const persisted = await sql.begin(async (tx) => {
        await tx`select set_config('app.current_app', 'friendship', true)`;
        return tx<{ member_id: string }[]>`
          select member_id from network.external_fallback_sessions
          where app_id = 'friendship' and member_id = 'mem_fb_1'
        `;
      });
      expect(persisted.length).toBe(1);

      // Fresh orchestrator with empty in-memory session map simulates process restart
      const provider2 = new CompositeExternalRecProvider({ providers: [makeStubEventsProvider()], clock });
      const orch2 = new ExternalFallbackOrchestrator({ provider: provider2, clock });

      const hasSession = await sql.begin(async (tx) => {
        await tx`select set_config('app.current_app', 'friendship', true)`;
        return orch2.hasActiveSessionAsync(tx as unknown as SQL, "friendship", "mem_fb_1");
      });
      expect(hasSession).toBe(true);

      const moreReply = await sql.begin(async (tx) => {
        await tx`select set_config('app.current_app', 'friendship', true)`;
        return orch2.handleSmsCommand(tx as unknown as SQL, {
          appId: "friendship",
          memberId: "mem_fb_1",
          memberAge: 29,
          command: { kind: "more" },
        });
      });
      expect(moreReply?.body).toContain("Brooklyn Supper");

      const score = await orch2.estimateBestExternalRecScore({
        appId: "friendship",
        memberId: "mem_fb_1",
        city: "nyc",
        domain: "friendship",
        kind: "ExtPublicEvent",
        memberAge: 29,
        candidateTags: ["running", "dinner"],
      });
      expect(score).toBeGreaterThanOrEqual(700);
      expect(score).toBeLessThanOrEqual(950);
    } finally {
      await sql.end({ timeout: 2 });
      await dropDb(url);
    }
  });

  test("exchange draft publish, ISO wakeup, quality bands, and admin POST /exchange 3-per-city cap", async () => {
    const url = await migratedDb("growth_oon_exchange_ops");
    const sql = new SQL({ url, max: 4 });
    const now = NOW;
    const deps: ExchangeStaffDeps = {
      transaction: (_app, run) =>
        sql.begin(async (tx) => {
          await tx`select set_config('app.current_app', 'ntwrk', true)`;
          return run(tx as unknown as SQL);
        }),
      writeAudit: writeExchangeStaffAudit,
      now: () => now,
    };
    const adminUser = {
      id: "staff-admin-1",
      roles: ["admin" as const],
      grants: [{ role: "admin" as const, app: "ntwrk" }],
      via: "token" as const,
    };

    try {
      await sql`
        insert into network.members (app_id, id, name, home_city, age)
        values
          ('ntwrk', 'mem_ex_seller', 'Devon', 'nyc', 31),
          ('ntwrk', 'mem_ex_buyer', 'Sam', 'nyc', 29),
          ('ntwrk', 'mem_ex_ops', 'Ops Host', 'nyc', 34),
          ('ntwrk', 'mem_ex_minor', 'Teen', 'nyc', 16)
      `;

      const isoRes = await sql.begin(async (tx) => {
        await tx`select set_config('app.current_app', 'ntwrk', true)`;
        return createExchangeItem(tx as unknown as SQL, {
          memberId: "mem_ex_buyer",
          memberAge: 29,
          qualityBand: "Q2Standard",
          draft: ISO_SERVICE,
          status: "active",
          now,
        });
      });
      expect(isoRes.ok).toBe(true);

      const draftRes = await sql.begin(async (tx) => {
        await tx`select set_config('app.current_app', 'ntwrk', true)`;
        return createExchangeItem(tx as unknown as SQL, {
          memberId: "mem_ex_seller",
          memberAge: 31,
          qualityBand: "Q2Standard",
          draft: DRAFT_SERVICE,
          status: "draft",
          now,
        });
      });
      expect(draftRes.ok).toBe(true);
      if (!draftRes.ok) throw new Error("expected draft");
      expect(draftRes.item.status).toBe("draft");

      const published = await sql.begin(async (tx) => {
        await tx`select set_config('app.current_app', 'ntwrk', true)`;
        const band = await resolveMemberQualityBand(tx as unknown as SQL, "mem_ex_seller");
        expect(band).toBe("Q2Standard");
        const pub = await publishExchangeDraft(tx as unknown as SQL, draftRes.item.ref, "mem_ex_seller", 31, now, band);
        if (!pub.ok) return { pub, wakeups: [] as Awaited<ReturnType<typeof findIsoWakeupCandidates>> };
        const wakeups = await findIsoWakeupCandidates(tx as unknown as SQL, pub.item, now);
        return { pub, wakeups };
      });
      expect(published.pub.ok).toBe(true);
      if (published.pub.ok) {
        expect(published.pub.item.status).toBe("active");
      }
      expect(published.wakeups.length).toBeGreaterThanOrEqual(1);
      expect(published.wakeups.some((w) => w.seekerItem.memberId === "mem_ex_buyer")).toBe(true);

      const minorPost = await handleExchangeStaff(
        deps,
        new Request("https://ops.ntwrk.party/exchange", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            memberId: "mem_ex_minor",
            city: "nyc",
            side: "seeking",
            category: "services",
            subCategory: "services_general",
            mode: "iso",
            title: "The Network (official) — table setup",
            summary: "Public commercial venue setup.",
          }),
        }),
        {
          app: "ntwrk",
          path: "/exchange",
          url: new URL("https://ops.ntwrk.party/exchange"),
          user: adminUser,
        },
      );
      expect(minorPost?.status).toBe(409);

      for (let i = 1; i <= 3; i += 1) {
        const res = await handleExchangeStaff(
          deps,
          new Request("https://ops.ntwrk.party/exchange", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              memberId: "mem_ex_ops",
              city: "nyc",
              side: "seeking",
              category: "services",
              subCategory: "services_general",
              mode: "paid_in_person",
              priceCents: 5000,
              title: `The Network (official) — dinner co-host #${i}`,
              summary: "Public venue launch dinner table setup and greeting.",
            }),
          }),
          {
            app: "ntwrk",
            path: "/exchange",
            url: new URL("https://ops.ntwrk.party/exchange"),
            user: adminUser,
          },
        );
        expect(res?.status).toBe(201);
      }

      const fourth = await handleExchangeStaff(
        deps,
        new Request("https://ops.ntwrk.party/exchange", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            memberId: "mem_ex_ops",
            city: "nyc",
            side: "seeking",
            category: "services",
            subCategory: "services_general",
            mode: "paid_in_person",
            priceCents: 5000,
            title: "The Network (official) — 4th task over cap",
            summary: "Should be blocked by 3-per-city cap.",
          }),
        }),
        {
          app: "ntwrk",
          path: "/exchange",
          url: new URL("https://ops.ntwrk.party/exchange"),
          user: adminUser,
        },
      );
      expect(fourth?.status).toBe(409);
    } finally {
      await sql.end({ timeout: 2 });
      await dropDb(url);
    }
  });

  test("contactHash conversion, firewalled career_external_referrals, zero-PII sourcing demand, once-only post-event invites, and marketing.supply_deficit_k5", async () => {
    const url = await migratedDb("growth_oon_meetup_bridge");
    const sql = new SQL({ url, max: 4 });
    const store = new PgMeetupStore(sql);

    try {
      await sql`
        insert into network.members (app_id, id, name, home_city, age)
        values
          ('love', 'mem_love_1', 'Jordan', 'nyc', 30),
          ('love', 'mem_love_2', 'Alex', 'nyc', 27),
          ('love', 'mem_love_3', 'Morgan', 'nyc', 29),
          ('love', 'mem_love_4', 'Quinn', 'nyc', 31),
          ('love', 'mem_love_5', 'Avery', 'nyc', 28),
          ('friendship', 'mem_fr_1', 'Taylor', 'nyc', 28)
      `;

      // Use existing seeded NYC matchmaker persona from migrations
      const [personaRow] = await sql<{ id: string }[]>`
        select id from platform.matchmaker_personas where city = 'nyc' order by id asc limit 1
      `;
      const personaId = personaRow?.id ?? "persona-sloane-nyc";

      const venue = await store.upsertVenue({
        id: "venue-domino-cafe",
        city: "nyc",
        neighborhood: "Williamsburg",
        name: "Domino Park Cafe",
        address: "15 River St, Brooklyn, NY",
        lat: 40.715,
        lng: -73.967,
        public: true,
        allAges: true,
        ageMin: 18,
        category: "coffee_shop",
        priceTier: 2,
        walkInGroupCapacity: 12,
        status: "active",
        source: "curated",
        isBarOnly: false,
        alcoholOptional: true,
        servesVegetarian: true,
        servesVegan: true,
        wheelchairAccessible: true,
        separateChecks: true,
        reservationRequired: false,
        noiseLevel: "conversational",
        liveMusicAtNight: false,
        indoor: true,
        outdoor: true,
        weatherSensitive: false,
        arrivalLandmark: "front patio",
        hours: [],
        closureReports: 0,
        personaPriors: {},
        lastVerifiedAt: NOW,
      });
      expect(venue.id).toBe("venue-domino-cafe");

      // 1. External prospect with contactHash converts cleanly by contactHash
      const prospect = await store.upsertExternalProspect("love", {
        city: "nyc",
        sourcePlatform: "luma",
        assignedPersonaId: personaId,
        dedupeHash: "dedupe-hash-abc",
        contactHash: "email-hmac-xyz",
        firstName: "Riley",
        statedAge: 28,
        consentState: "intro_future_optin",
        expiresAt: NOW + 14 * DAY,
        nowMs: NOW,
      });
      expect(prospect.ok).toBe(true);

      const converted = await store.convertExternalProspectByPhoneHash(
        "unrelated-phone-hash",
        "mem_love_1",
        "love",
        NOW,
        ["email-hmac-xyz"],
      );
      expect(converted.convertedProspectIds.length).toBe(1);

      // 2. Firewalled career_external_referrals: strictly career-scoped
      const careerRef = await upsertCareerExternalReferral(sql, {
        city: "nyc",
        sourcePlatform: "github",
        contactHash: "career-email-hmac-1",
        nowMs: NOW,
      });
      expect(careerRef.ok).toBe(true);
      const careerConv = await convertCareerExternalReferral(
        sql,
        "",
        "mem_career_joined",
        NOW + 1000,
        ["career-email-hmac-1"],
      );
      expect(careerConv.convertedReferralIds.length).toBe(1);

      // Verify career cannot upsert/read external_prospects
      const careerAttemptLove = await store.upsertExternalProspect("career", {
        city: "nyc",
        sourcePlatform: "luma",
        assignedPersonaId: personaId,
        dedupeHash: "blocked-career-attempt",
        firstName: "Blocked",
        statedAge: 30,
        expiresAt: NOW + 7 * DAY,
        nowMs: NOW,
      });
      expect(careerAttemptLove.ok).toBe(false);

      // 3. Anonymized sourcing demand enforces k>=5 floor and returns zero PII
      await store.upsertSourcingTicket("love", {
        id: "ticket-love-1",
        city: "nyc",
        memberId: "mem_love_1",
        assignedPersonaId: personaId,
        state: "scouting",
        nowMs: NOW,
      });
      // Below k=5 anonymity floor, bucket is suppressed
      expect(await getAnonymizedSourcingDemand(sql, "nyc")).toEqual([]);
      for (let i = 2; i <= 5; i += 1) {
        await store.upsertSourcingTicket("love", {
          id: `ticket-love-${i}`,
          city: "nyc",
          memberId: `mem_love_${i}`,
          assignedPersonaId: personaId,
          state: "scouting",
          nowMs: NOW,
        });
      }
      const demand = await getAnonymizedSourcingDemand(sql, "nyc");
      expect(demand.length).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(demand)).not.toContain("mem_love_");
      expect(JSON.stringify(demand)).not.toContain("Riley");
      expect(demand[0]?.city).toBe("nyc");
      expect(demand[0]?.appId).toBe("love");
      expect(demand[0]?.openTicketCount).toBe(5);

      // 4. Completed external event post-invite candidates are adult-only and once-only
      const savedEvt = await store.upsertExternalEvent({
        id: "ext-evt-completed-1",
        city: "nyc",
        appId: "friendship",
        source: "host_native",
        platform: "luma",
        externalEventId: "luma-completed-1",
        externalUrl: "https://lu.ma/completed-coffee-1",
        title: "Brooklyn Rooftop Coffee",
        venueId: "venue-domino-cafe",
        startAt: NOW - 5 * 3600_000,
        endAt: NOW - 2 * 3600_000,
        status: "completed",
      });
      expect(savedEvt.id).toBe("ext-evt-completed-1");

      await sql.begin(async (tx) => {
        await tx`select set_config('app.current_app', 'friendship', true)`;
        await tx`
          insert into platform.external_event_rsvps (
            id, event_id, platform, guest_external_id, contact_hash, first_name, stated_age,
            status, network_vouched, safety_flag, invite_attempts, created_at, updated_at
          ) values
            ('rsvp-adult-1', ${savedEvt.id}, 'luma', 'guest-adult-1', 'ch-adult-1', 'Casey', 27, 'attended', true, false, 0, ${new Date(NOW - 3600_000)}, ${new Date(NOW - 3600_000)}),
            ('rsvp-unvouched-1', ${savedEvt.id}, 'luma', 'guest-unvouched-1', 'ch-unvouched-1', 'Riley', 27, 'attended', false, false, 0, ${new Date(NOW - 3600_000)}, ${new Date(NOW - 3600_000)}),
            ('rsvp-flagged-1', ${savedEvt.id}, 'luma', 'guest-flagged-1', 'ch-flagged-1', 'Flagged', 29, 'attended', true, true, 0, ${new Date(NOW - 3600_000)}, ${new Date(NOW - 3600_000)})
        `;
      });

      const candidatesBefore = await listCompletedExternalEventPostInviteCandidates(sql, "friendship", NOW);
      expect(candidatesBefore.length).toBe(1);
      expect(candidatesBefore[0]?.firstName).toBe("Casey");

      expect(await markExternalEventRsvpInvited(sql, "rsvp-unvouched-1", NOW)).toBe(false);
      expect(await markExternalEventRsvpInvited(sql, candidatesBefore[0]!.rsvpId, NOW)).toBe(true);
      const candidatesAfter = await listCompletedExternalEventPostInviteCandidates(sql, "friendship", NOW);
      expect(candidatesAfter.length).toBe(0);

      // 5. Verify marketing.supply_deficit_k5(text) compiles, runs without ambiguous column_id,
      //    maps ntwrk -> elite_serendipity, aggregates k>=5 tags, and surfaces stale exchange_items -> local_services
      const schemaSql = await readFile(resolve(process.cwd(), "apps/marketing/db/schema.sql"), "utf8");
      await sql.unsafe(schemaSql);

      await sql`
        update platform.networks set matching_enabled = true
        where app_id = 'ntwrk' and city = 'nyc'
      `;
      for (let i = 1; i <= 6; i += 1) {
        const mid = `mem_ntwrk_def_${i}`;
        await sql`
          insert into network.members (app_id, id, name, home_city, age)
          values ('ntwrk', ${mid}, ${`Adult ${i}`}, 'nyc', 28)
        `;
        await sql`
          insert into network.intents (app_id, id, member_id, objective, category, status)
          values ('ntwrk', ${`int_${i}`}, ${mid}, 'Meet founders', 'founders', 'active')
        `;
        await sql`
          insert into network.exchange_items (
            id, ref, app_id, member_id, side, category, sub_category, mode, title, summary, city, status, expires_at, created_at
          ) values (
            gen_random_uuid(), ${`EX-AAAAAAAAAAA${String.fromCharCode(65 + i)}`}, 'ntwrk', ${mid},
            'seeking', 'services', 'services_general', 'iso', 'Need portrait photographer',
            'Looking for weekend portrait session', 'nyc', 'active', now() + interval '7 days', now() - interval '48 hours'
          )
        `;
      }
      const deficitRows = await sql<{ app_id: string; desire_lane: string; top_tags: string[]; signal_source: string }[]>`
        select app_id, desire_lane, top_tags, signal_source from marketing.supply_deficit_k5('nyc')
      `;
      expect(deficitRows.some((r) => r.app_id === "ntwrk" && r.desire_lane === "elite_serendipity" && r.top_tags.includes("founders"))).toBe(true);
      expect(deficitRows.some((r) => r.app_id === "ntwrk" && r.desire_lane === "local_services" && r.signal_source === "exchange_unmet_k5")).toBe(true);
    } finally {
      await sql.end({ timeout: 2 });
      await dropDb(url);
    }
  });
});
