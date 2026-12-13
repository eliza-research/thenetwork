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
  exchangeFallbackCurrent,
  findIsoWakeupCandidates,
  handleExchangeStaff,
  listActiveExchangeItemsForCity,
  publishExchangeDraft,
  resolveMemberQualityBand,
  writeExchangeStaffAudit,
  type ExchangeStaffDeps,
} from "../service/exchange-store.ts";
import {
  PgMeetupStore,
  convertPeonExternalReferral,
  getAnonymizedSourcingDemand,
  listCompletedExternalEventPostInviteCandidates,
  markExternalEventRsvpInvited,
  upsertPeonExternalReferral,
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
    supportedDomains: ["friendship", "dating"],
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
        values ('friends', 'mem_fb_1', 'Maya', 'nyc', 29)
      `;
      const provider1 = new CompositeExternalRecProvider({ providers: [makeStubEventsProvider()], clock });
      const orch1 = new ExternalFallbackOrchestrator({ provider: provider1, clock });

      const first = await sql.begin(async (tx) => {
        await tx`select set_config('app.current_app', 'friends', true)`;
        return orch1.fetchRecommendations(tx as unknown as SQL, {
          appId: "friends",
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
        await tx`select set_config('app.current_app', 'friends', true)`;
        return tx<{ member_id: string }[]>`
          select member_id from network.external_fallback_sessions
          where app_id = 'friends' and member_id = 'mem_fb_1'
        `;
      });
      expect(persisted.length).toBe(1);

      // Fresh orchestrator with empty in-memory session map simulates process restart
      const provider2 = new CompositeExternalRecProvider({ providers: [makeStubEventsProvider()], clock });
      const orch2 = new ExternalFallbackOrchestrator({ provider: provider2, clock });

      const hasSession = await sql.begin(async (tx) => {
        await tx`select set_config('app.current_app', 'friends', true)`;
        return orch2.hasActiveSessionAsync(tx as unknown as SQL, "friends", "mem_fb_1");
      });
      expect(hasSession).toBe(true);

      const moreReply = await sql.begin(async (tx) => {
        await tx`select set_config('app.current_app', 'friends', true)`;
        return orch2.handleSmsCommand(tx as unknown as SQL, {
          appId: "friends",
          memberId: "mem_fb_1",
          memberAge: 29,
          command: { kind: "more" },
        });
      });
      expect(moreReply?.body).toContain("Brooklyn Supper");
      await sql.begin(async tx => {
        await tx`select set_config('app.current_app', 'friends', true)`;
        const [page] = await tx`select last_shown from network.external_fallback_sessions
          where app_id = 'friends' and member_id = 'mem_fb_1'`;
        const list = page!.last_shown;
        const choice = (typeof list === "string" ? JSON.parse(list) : list)[0];
        expect(choice.id).not.toBe(first.recs[0]!.id);
        const saved = await orch1.handleSmsCommand(tx as unknown as SQL, {
          appId: "friends", memberId: "mem_fb_1", memberAge: 29, command: { kind: "save", index: 1 },
        });
        expect(saved?.body).toContain(choice.title);
        expect(await tx`select rec_id from network.external_rec_feedback where action = 'saved'`)
          .toEqual([{ rec_id: choice.id }]);
      });

      const score = await orch2.estimateBestExternalRecScore({
        appId: "friends",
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

  test("external pages reserve the remaining daily and weekly allowance across parallel workers", async () => {
    const url = await migratedDb("external_page_caps");
    const sql = new SQL({ url, max: 4 });
    const clock = new SimClock(NOW);
    try {
      for (const count of [2, 9]) {
        const id = `cap-${count}`;
        await sql`insert into network.members (app_id, id, name, home_city, age) values ('friends', ${id}, 'Maya', 'nyc', 29)`;
        await sql`insert into network.external_rec_feedback (app_id, member_id, rec_id, provider, domain, city, action, created_at)
          select 'friends', ${id}, 'prior-' || i, 'luma', 'friendship', 'nyc', 'shown', ${new Date(count === 9 ? NOW - 2 * DAY : NOW)}
          from generate_series(1, ${count}::int) as i`;
        const page = () => sql.begin(async tx => {
          await tx`select set_config('app.current_app', 'friends', true)`;
          const provider = new CompositeExternalRecProvider({ providers: [makeStubEventsProvider()], clock });
          const worker = new ExternalFallbackOrchestrator({ clock, provider });
          return worker.fetchRecommendations(tx, {
            appId: "friends", memberId: id, city: "nyc", domain: "friendship", memberAge: 29,
            candidateTags: [], inNetworkCount: 0, hoursWaited: 48, limit: 2,
          });
        });
        const results = await Promise.all([page(), page()]);
        expect(results.flatMap(result => result.recs)).toHaveLength(1);
        expect(await sql`select rec_id from network.external_rec_feedback where member_id = ${id} and action = 'shown'`).toHaveLength(count + 1);
      }
    } finally {
      await sql.end({ timeout: 2 });
      await dropDb(url);
    }
  });

  test("more keeps the time, price and activity limits after restart and an empty window stays empty", async () => {
    const url = await migratedDb("external_page_limits");
    const sql = new SQL({ url, max: 4 });
    const clock = new SimClock(NOW);
    const base = makeStubEventsProvider();
    const provider: ExternalRecProvider = {
      ...base,
      async fetchCandidates(query, ctx) {
        const reply = await base.fetchCandidates(query, ctx);
        return { ...reply, candidates: reply.candidates.map((item, index) => ({
          ...item,
          priceCents: index === 1 ? 5000 : 0,
          ...(index === 2 ? { title: "Cocktails and wine tasting", venue: "Beer bar" } : {}),
          ...(index === 3 ? { startsAt: undefined } : {}),
        })) };
      },
    };
    const worker = () => new ExternalFallbackOrchestrator({
      provider: new CompositeExternalRecProvider({ providers: [provider], clock }), clock,
    });
    const input = {
      appId: "friends", memberId: "m", memberAge: 29, city: "nyc", domain: "friendship",
      candidateTags: [], inNetworkCount: 0, hoursWaited: 48, limit: 1,
      redLines: { strictSober: true }, maxBudgetCents: 0,
    } as const;
    try {
      await sql`insert into network.members (app_id, id, name, home_city, age) values ('friends', 'm', 'Maya', 'nyc', 29)`;
      const none = await sql.begin(tx => worker().fetchRecommendations(tx, { ...input, requestedWindow: { from: NOW, to: NOW + 60_000 } }));
      expect(none.recs).toEqual([]);
      const first = await sql.begin(tx => worker().fetchRecommendations(tx, { ...input, requestedWindow: { from: NOW, to: NOW + 4 * DAY } }));
      expect(first.recs.map(rec => rec.title)).toEqual(["Brooklyn Supper & Run Club #1"]);
      const next = await sql.begin(tx => worker().handleSmsCommand(tx, { ...input, command: { kind: "more" } }));
      expect(next?.publicLinks).toEqual([]);
      expect(await sql`select rec_id from network.external_rec_feedback where member_id = 'm' and action = 'shown'`).toHaveLength(1);
      const query = { ...input, kind: "ExtPublicEvent" } as const;
      const replica = () => new CompositeExternalRecProvider({ providers: [provider], clock, sql });
      const writer = replica();
      const firstPage = await writer.query(query);
      const reader = replica();
      const warm = await reader.query(query);
      expect(warm.cacheHit).toBe(true);
      expect(warm.items).toEqual(firstPage.items);
      await writer.quarantineKey("LU.MA", "domain", "reported listing");
      expect((await reader.query(query)).items).toEqual([]);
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

      const meetup = new PgMeetupStore(sql, new SimClock(now));
      await sql`update platform.networks set matching_enabled = (app_id = 'ntwrk') where city = 'nyc'`;
      expect((await meetup.cityReadinessSnapshot("nyc"))[0]?.activeNetworks).toEqual(["ntwrk:nyc"]);

      for (const id of ["mem_ex_seller", "mem_ex_buyer"]) {
        const [person] = await sql<{id: string}[]>`insert into platform.people (id, lowest_age) values (gen_random_uuid(), 28) returning id`;
        await sql`update network.members set person_id = ${person!.id} where id = ${id} and app_id = 'ntwrk'`;
        await sql`insert into platform.memberships (app_id, person_id, member_id, state, profile)
          values ('ntwrk', ${person!.id}, ${id}, 'active', '{"lanesPreferences":{"exchangeEnabled":true}}')`;
      }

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

      expect(await listActiveExchangeItemsForCity(sql, "nyc", now)).toHaveLength(2);
      expect(await listActiveExchangeItemsForCity(sql, "nyc", now, { createdBy: now - DAY })).toEqual([]);
      if (!isoRes.ok) throw new Error(isoRes.reason);
      const sendId = `exchange_fallback:${isoRes.item.id}:${Math.floor(now / DAY)}`;
      expect(await exchangeFallbackCurrent(sql, "mem_ex_buyer", sendId, now)).toBe(true);
      expect(await exchangeFallbackCurrent(sql, "mem_ex_seller", sendId, now)).toBe(false);
      expect(await exchangeFallbackCurrent(sql, "mem_ex_buyer", sendId, isoRes.item.expiresAt)).toBe(false);
      await sql`update platform.memberships set profile = '{"lanesPreferences":{"exchangeEnabled":false}}' where member_id='mem_ex_buyer'`;
      expect(await exchangeFallbackCurrent(sql, "mem_ex_buyer", sendId, now)).toBe(false);
      expect((await listActiveExchangeItemsForCity(sql, "nyc", now)).map(item => item.memberId)).toEqual(["mem_ex_seller"]);
      if (published.pub.ok) expect(await findIsoWakeupCandidates(sql, published.pub.item, now)).toEqual([]);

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

  test("contactHash conversion, firewalled peon_external_referrals, zero-PII sourcing demand, once-only post-event invites, and marketing.supply_deficit_k5", async () => {
    const url = await migratedDb("growth_oon_meetup_bridge");
    const sql = new SQL({ url, max: 4 });
    const store = new PgMeetupStore(sql);

    try {
      await sql`
        insert into network.members (app_id, id, name, home_city, age)
        values
          ('slop', 'mem_slop_1', 'Jordan', 'nyc', 30),
          ('slop', 'mem_slop_2', 'Alex', 'nyc', 27),
          ('slop', 'mem_slop_3', 'Morgan', 'nyc', 29),
          ('slop', 'mem_slop_4', 'Quinn', 'nyc', 31),
          ('slop', 'mem_slop_5', 'Avery', 'nyc', 28),
          ('friends', 'mem_fr_1', 'Taylor', 'nyc', 28)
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
      const prospect = await store.upsertExternalProspect("slop", {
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
        "mem_slop_1",
        "slop",
        NOW,
        ["email-hmac-xyz"],
      );
      expect(converted.convertedProspectIds.length).toBe(1);

      // 2. Firewalled peon_external_referrals: strictly peon-scoped
      const peonRef = await upsertPeonExternalReferral(sql, {
        city: "nyc",
        sourcePlatform: "github",
        contactHash: "peon-email-hmac-1",
        nowMs: NOW,
      });
      expect(peonRef.ok).toBe(true);
      const peonConv = await convertPeonExternalReferral(
        sql,
        "",
        "mem_peon_joined",
        NOW + 1000,
        ["peon-email-hmac-1"],
      );
      expect(peonConv.convertedReferralIds.length).toBe(1);

      // Verify peon cannot upsert/read external_prospects
      const peonAttemptSlop = await store.upsertExternalProspect("peon", {
        city: "nyc",
        sourcePlatform: "luma",
        assignedPersonaId: personaId,
        dedupeHash: "blocked-peon-attempt",
        firstName: "Blocked",
        statedAge: 30,
        expiresAt: NOW + 7 * DAY,
        nowMs: NOW,
      });
      expect(peonAttemptSlop.ok).toBe(false);

      // 3. Anonymized sourcing demand enforces k>=5 floor and returns zero PII
      await store.upsertSourcingTicket("slop", {
        id: "ticket-slop-1",
        city: "nyc",
        memberId: "mem_slop_1",
        assignedPersonaId: personaId,
        state: "scouting",
        nowMs: NOW,
      });
      // Below k=5 anonymity floor, bucket is suppressed
      expect(await getAnonymizedSourcingDemand(sql, "nyc")).toEqual([]);
      for (let i = 2; i <= 5; i += 1) {
        await store.upsertSourcingTicket("slop", {
          id: `ticket-slop-${i}`,
          city: "nyc",
          memberId: `mem_slop_${i}`,
          assignedPersonaId: personaId,
          state: "scouting",
          nowMs: NOW,
        });
      }
      const demand = await getAnonymizedSourcingDemand(sql, "nyc");
      expect(demand.length).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(demand)).not.toContain("mem_slop_");
      expect(JSON.stringify(demand)).not.toContain("Riley");
      expect(demand[0]?.city).toBe("nyc");
      expect(demand[0]?.appId).toBe("slop");
      expect(demand[0]?.openTicketCount).toBe(5);

      // 4. Completed external event post-invite candidates are adult-only and once-only
      const savedEvt = await store.upsertExternalEvent({
        id: "ext-evt-completed-1",
        city: "nyc",
        appId: "friends",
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
        await tx`select set_config('app.current_app', 'friends', true)`;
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

      await sql`update platform.external_event_rsvps set status='approved' where id='rsvp-adult-1'`;
      expect(await listCompletedExternalEventPostInviteCandidates(sql, "friends", NOW)).toEqual([]);
      expect(await markExternalEventRsvpInvited(sql, "rsvp-adult-1", NOW)).toBe(false);
      await sql`update platform.external_event_rsvps set status='attended' where id='rsvp-adult-1'`;
      const candidatesBefore = await listCompletedExternalEventPostInviteCandidates(sql, "friends", NOW);
      expect(candidatesBefore.length).toBe(1);
      expect(candidatesBefore[0]?.firstName).toBe("Casey");

      expect(await markExternalEventRsvpInvited(sql, "rsvp-unvouched-1", NOW)).toBe(false);
      expect(await markExternalEventRsvpInvited(sql, candidatesBefore[0]!.rsvpId, NOW)).toBe(true);
      const candidatesAfter = await listCompletedExternalEventPostInviteCandidates(sql, "friends", NOW);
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
