import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { DAY, HOUR, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { simulatedServiceJudge } from "../../engine/src/reviewJudge.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { seedCity } from "../db/city-seed.ts";
import { NetworkService } from "../service/service.ts";

const T = 60_000;
const START = Date.UTC(2026, 9, 14, 18, 0, 0);

describe.skipIf(!pgAvailable)("proactiveColdStartFallbackTick quarantine and failed age-check guards (PG 16)", () => {
  let dbUrl = "";
  let sql: SQL;

  beforeAll(async () => {
    dbUrl = await migratedDb("cold_start_fallback_safety");
    sql = new SQL(dbUrl);
    await seedCity(sql, "sf");
  }, T);

  afterAll(async () => {
    await sql?.close();
    if (dbUrl) await dropDb(dbUrl);
  });

  async function seedLoveMember(svc: NetworkService, phone: string, firstName: string) {
    const rt = svc.runtimeFor("love")!;
    const joined = await svc.accounts.join(APPS.love, { e164: phone, personId: null }, {
      firstName,
      age: 29,
      homeCity: "sf",
      neighborhood: "Hayes Valley",
      consent: { sms: true, wording: APPS.love.consent.text },
    });
    expect(joined.ok).toBe(true);
    if (!joined.ok) throw new Error("join failed");
    const memberId = joined.membership.memberId;
    const personId = joined.membership.personId;

    await rt.scoped(async tx => {
      await tx`
        insert into network.facets (id, app_id, member_id, kind, value, tags, status, privacy_scope, source, provenance)
        values
          (${`${memberId}:optin`}, 'love', ${memberId}, 'preference', 'open to external matchmaker scouting',
           array['external_scout_opt_in', 'love:gender:woman', 'love:seeks:man', 'interest:jazz'], 'confirmed', 'matchable', 'member', 'said')
        on conflict do nothing`;
    });

    await rt.unitOfWork(n => {
      const net = n as unknown as { members: Map<string, { stage: string; verified?: boolean }>; dirty: boolean };
      const m = net.members.get(memberId);
      if (m) {
        m.stage = "active";
        m.verified = true;
        net.dirty = true;
      }
    });
    return { rt, memberId, personId };
  }

  test("excludes active person_safety_quarantine, valid confirmed staff verify:age:fail, and age_check_carryovers while allowing expired/future facets", async () => {
    const clock = new SimClock(START);
    const svc = new NetworkService({
      url: dbUrl,
      clock,
      env: { PLATFORM_ENV: "dev", NETWORK_EXTERNAL_FALLBACK: "1" },
      networks: [{ id: "love:sf" }],
      reviewJudge: simulatedServiceJudge({ exceptions: true }),
      notify: false,
      log: () => {},
    });
    await svc.start();
    try {
      const quarantined = await seedLoveMember(svc, "+12125550701", "Quinn");
      const activeFail = await seedLoveMember(svc, "+12125550702", "Nora");
      const carryover = await seedLoveMember(svc, "+12125550703", "Maya");
      const expiredFail = await seedLoveMember(svc, "+12125550704", "Claire");

      const rt = quarantined.rt;
      const tickNow = START + 36 * HOUR;

      // 1. Active safety quarantine on quarantined member
      await svc.accounts.recordSafetyQuarantine(quarantined.personId, "safety_review", "love", "case-cs-1", clock.now());

      // 2. Currently valid confirmed staff verify:age:fail facet on activeFail member
      await rt.scoped(async tx => {
        await tx`
          insert into network.facets (id, app_id, member_id, kind, value, tags, status, privacy_scope, source, provenance, valid_from)
          values (${`${activeFail.memberId}:verify:age`}, 'love', ${activeFail.memberId}, 'fact',
            'Stripe Identity age check failed', array['verify:age:fail']::text[], 'confirmed', 'agent_private', 'staff', 'vouched',
            ${new Date(START)})`;
      });

      // 3. Age-check carryover on carryover member
      await rt.scoped(async tx => {
        await tx`
          insert into platform.age_check_carryovers (person_id, app_id)
          values (${carryover.personId}::uuid, 'love')`;
      });

      // 4. Expired and future verify:age:fail facets on expiredFail member (must NOT block)
      await rt.scoped(async tx => {
        await tx`
          insert into network.facets (id, app_id, member_id, kind, value, tags, status, privacy_scope, source, provenance, valid_from, valid_to)
          values
            (${`${expiredFail.memberId}:verify:age:expired`}, 'love', ${expiredFail.memberId}, 'fact',
             'Expired failure', array['verify:age:fail']::text[], 'confirmed', 'agent_private', 'staff', 'vouched',
             ${new Date(tickNow - 4 * HOUR)}, ${new Date(tickNow - HOUR)}),
            (${`${expiredFail.memberId}:verify:age:future`}, 'love', ${expiredFail.memberId}, 'fact',
             'Future failure', array['verify:age:fail']::text[], 'confirmed', 'agent_private', 'staff', 'vouched',
             ${new Date(tickNow + HOUR)}, null)`;
      });

      const prospectUpsert = await svc.meetup.upsertExternalProspect("love", {
        id: "ep-cs-safety-1",
        city: "sf",
        sourcePlatform: "hinge",
        assignedPersonaId: "sf-m",
        dedupeHash: "dedupe-cs-safety-1",
        firstName: "Owen",
        statedAge: 30,
        gender: "man",
        seeks: ["woman"],
        neighborhood: "Hayes Valley",
        facets: { interest: "jazz" },
        consentState: "intro_future_optin",
        expiresAt: clock.now() + 20 * DAY,
        recontactCount: 0,
      });
      expect(prospectUpsert.ok).toBe(true);

      clock.advance(36 * HOUR);
      const delivered = await svc.proactiveColdStartFallbackTick(rt);
      expect(delivered).toBe(1);

      const tickets = await sql<{ id: string }[]>`
        select id from platform.external_sourcing_tickets
        where id like 'sourcing:love:sf:%'
        order by id`;
      expect(tickets.map(t => t.id)).toEqual([`sourcing:love:sf:${expiredFail.memberId}`]);
    } finally {
      await svc.close();
    }
  }, T);

  test("defense-in-depth TS guard drops rows marked quarantined or age_check_failed even if returned by SQL", async () => {
    const clock = new SimClock(START + 72 * HOUR);
    let fallbackCalled = 0;
    let ticketCreated = 0;
    const fakeTx = (async (strings: TemplateStringsArray) => {
      const q = strings.join(" ").toLowerCase();
      if (q.includes("from network.members m") && q.includes("platform.matching_ages")) {
        return [
          {
            id: "m_quarantined",
            person_id: "p_q",
            age: 29,
            matching_age: 29,
            home_area: "Hayes Valley",
            joined_at: new Date(START),
            prefs: null,
            minor_signal_at: null,
            age_conflict: false,
            banned: false,
            staff_held: false,
            report_held: false,
            age_check_failed: false,
            quarantined: true,
          },
          {
            id: "m_age_failed",
            person_id: "p_f",
            age: 29,
            matching_age: 29,
            home_area: "Hayes Valley",
            joined_at: new Date(START),
            prefs: null,
            minor_signal_at: null,
            age_conflict: false,
            banned: false,
            staff_held: false,
            report_held: false,
            age_check_failed: true,
            quarantined: false,
          },
        ];
      }
      return [];
    }) as unknown as SQL;

    const fakeRt = {
      id: "love:sf",
      city: "sf",
      app: { id: "love" },
      net: { opps: new Map() },
      scoped: async <T>(fn: (tx: SQL) => Promise<T>) => fn(fakeTx),
    };
    const fakeService = {
      clock,
      env: {},
      sql: fakeTx,
      externalFallbackEnabled: () => true,
      meetup: {
        listActiveVenues: async () => [],
        listMatchmakerPersonas: async () => [],
        listEligibleExternalProspects: async () => [],
        upsertExternalEvent: async () => {},
        upsertSourcingTicket: async () => { ticketCreated++; return { ok: true }; },
      },
      fallback: {
        estimateBestExternalRecScore: async () => { fallbackCalled++; return 700; },
        fetchRecommendations: async () => { fallbackCalled++; return undefined; },
      },
      emitSupplyGapSignal: async () => {},
    };

    const delivered = await NetworkService.prototype.proactiveColdStartFallbackTick.call(fakeService, fakeRt as any);
    expect(delivered).toBe(0);
    expect(fallbackCalled).toBe(0);
    expect(ticketCreated).toBe(0);
  });
});
