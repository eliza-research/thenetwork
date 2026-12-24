import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { CITY_TZ, DAY, SimClock, fromLocal } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { serveHttp } from "../../core/src/runtime/http.ts";
import { NetworkService } from "../service/service.ts";

const TOKENS = "admin@love:adm-love-tok,reviewer@love:rev-love-tok";
const WED_02_NYC = fromLocal(2026, 11, 18, 2, CITY_TZ.nyc);
const WED_14_NYC = fromLocal(2026, 11, 18, 14, CITY_TZ.nyc);

async function seedAdultMember(
  sql: SQL,
  svc: NetworkService,
  opts: { memberId: string; phone: string; name: string; age?: number; nowMs: number },
): Promise<{ personId: string; phoneHash: string }> {
  const personId = randomUUID();
  const phoneHash = svc.accounts.phoneHash(opts.phone);
  const now = new Date(opts.nowMs);
  const age = opts.age ?? 28;
  await sql`
    insert into platform.people (id, lowest_age, phone_hash, created_at)
    values (${personId}::uuid, ${age}, ${phoneHash}, ${now})
  `;
  await sql`
    insert into platform.phone_identities (e164, person_id, verified_at, method, last_seen_at)
    values (${opts.phone}, ${personId}::uuid, ${now}, 'otp_sms', ${now})
  `;
  await sql`
    insert into platform.memberships (app_id, person_id, member_id, state, first_name, joined_at)
    values ('love', ${personId}::uuid, ${opts.memberId}, 'active', ${opts.name}, ${now})
  `;
  await sql.begin(async tx => {
    await tx`select set_config('app.app_id', 'love', true), set_config('app.current_app', 'love', true)`;
    await tx`
      insert into network.members (app_id, id, person_id, name, home_city, home_area, account_status, age, opted_out, joined_at)
      values ('love', ${opts.memberId}, ${personId}::uuid, ${opts.name}, 'nyc', 'soho', 'active', ${age}, false, ${now})
    `;
  });
  return { personId, phoneHash };
}

async function seedReviewItem(
  sql: SQL,
  opts: {
    opportunityId: string;
    memberId: string;
    city?: string;
    decision: "approve" | "reject" | "expired" | null;
    nowMs: number;
  },
): Promise<void> {
  const now = new Date(opts.nowMs);
  const deadline = new Date(opts.nowMs + DAY);
  const city = opts.city ?? "nyc";
  await sql.begin(async tx => {
    await tx`select set_config('app.app_id', 'love', true), set_config('app.current_app', 'love', true)`;
    await tx`
      insert into network.opportunities (app_id, id, kind, state, city, objective)
      values ('love', ${opts.opportunityId}, 'one_on_one', 'booked', ${city}, 'warm_invite')
    `;
    await tx`
      insert into network.participations (app_id, opportunity_id, member_id, status)
      values ('love', ${opts.opportunityId}, ${opts.memberId}, 'confirmed')
    `;
    await tx`
      insert into network.review_items (app_id, opportunity_id, queued_at, deadline, decision, reviewer, decided_at)
      values (
        'love',
        ${opts.opportunityId},
        ${now},
        ${deadline},
        ${opts.decision},
        ${opts.decision ? "reviewer@love" : null},
        ${opts.decision ? now : null}
      )
    `;
  });
}

describe.skipIf(!pgAvailable)("sourcing ticket transition, scout, and warm_invite DB guards", () => {
  let dbUrl = "";
  let sql!: SQL;
  let svc!: NetworkService;
  let clock!: SimClock;
  let mockServer!: Awaited<ReturnType<typeof serveHttp>>;
  let mockFeedCalls = 0;

  beforeAll(async () => {
    dbUrl = await migratedDb("sourcing_tkt_guards");
    sql = new SQL({ url: dbUrl, max: 4 });
    clock = new SimClock(WED_02_NYC);
    mockServer = await serveHttp({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        const u = new URL(req.url);
        if (u.pathname.endsWith("/v1/feed")) {
          mockFeedCalls++;
          return Response.json({
            profiles: [{ id: `ext-prof-${mockFeedCalls}`, name: "Alex", age: 27, gender: "woman", neighborhood: "soho", bio: "coffee" }],
          });
        }
        if (u.pathname.endsWith("/v1/like")) {
          return Response.json({ matched: true });
        }
        return new Response("not found", { status: 404 });
      },
    });
    svc = new NetworkService({
      url: dbUrl,
      clock,
      instance: "sourcing-tkt-guards",
      networks: [{ id: "love:nyc" }],
      tokens: TOKENS,
      env: {
        PLATFORM_ENV: "dev",
        MOCK_SERVICES_URL: `http://127.0.0.1:${mockServer.port}`,
      },
      log: () => {},
    });
    await svc.start();
  }, 120_000);

  afterAll(async () => {
    mockServer?.stop();
    await svc?.close(true);
    await sql?.close();
    if (dbUrl) await dropDb(dbUrl);
  }, 60_000);

  async function staffPost(path: string, body: Record<string, unknown>) {
    return svc.fetch(new Request(`http://localhost/apps/love${path}`, {
      method: "POST",
      headers: {
        authorization: "Bearer rev-love-tok",
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    }));
  }

  const validGate = {
    meetupCompleted: true,
    memberAttended: true,
    prospectAttended: true,
    safetyOrRedFlag: false,
    catfishOrAgeMismatch: false,
    memberQualityPositive: true,
    memberVouchedForOthers: false,
    statedAge: 28,
    optedOut: false,
    banned: false,
    alreadyMember: false,
    inviteAttempts: 0,
    safeFollowupWindow: true,
  };

  test("enforces server-side local quiet hours and persisted approved reviewItemId on POST /matchmakers/tickets/:id/transition warm_invite", async () => {
    clock.set(WED_02_NYC);
    await seedAdultMember(sql, svc, { memberId: "m-good-win", phone: "+12125550101", name: "Maya", nowMs: WED_02_NYC });
    await seedAdultMember(sql, svc, { memberId: "m-other-win", phone: "+12125550191", name: "OtherMember", nowMs: WED_02_NYC });
    await seedReviewItem(sql, { opportunityId: "rev-item-approved", memberId: "m-good-win", decision: "approve", nowMs: WED_02_NYC });
    await seedReviewItem(sql, { opportunityId: "rev-item-pending", memberId: "m-good-win", decision: null, nowMs: WED_02_NYC });
    await seedReviewItem(sql, { opportunityId: "rev-item-rejected", memberId: "m-good-win", decision: "reject", nowMs: WED_02_NYC });
    await seedReviewItem(sql, { opportunityId: "rev-item-other-member", memberId: "m-other-win", decision: "approve", nowMs: WED_02_NYC });
    const prospectId = "ep-win-1";
    const dedupeHash = "dedupe-win-1";
    expect(await svc.meetup.upsertExternalProspect("love", {
      id: prospectId, city: "nyc", sourcePlatform: "hinge", assignedPersonaId: "nyc-f",
      dedupeHash, statedAge: 28, consentState: "intro_future_optin", expiresAt: WED_02_NYC + 7 * DAY,
    })).toEqual({ ok: true, id: prospectId });

    // Ticket without persisted reviewItemId
    expect(await svc.meetup.upsertSourcingTicket("love", {
      id: "tkt-win-1", city: "nyc", appId: "love", memberId: "m-good-win",
      prospectId, prospectDedupeHash: dedupeHash, assignedPersonaId: "nyc-f",
      state: "quality_gate", nowMs: WED_02_NYC,
    })).toEqual({ ok: true, id: "tkt-win-1" });

    // 1) At 02:00 NYC local time, even with a real approved reviewItemId, caller-forged safeFollowupWindow: true must be refused by server clock
    const nightRes = await staffPost("/matchmakers/tickets/tkt-win-1/transition", {
      state: "warm_invite",
      reviewItemId: "rev-item-approved",
      warmInviteGate: validGate,
    });
    expect(nightRes.status).toBe(403);
    expect(await nightRes.json()).toMatchObject({ ok: false, reason: "quality_gate_failed" });
    const afterNight = await svc.meetup.getSourcingTicket("love", "tkt-win-1");
    expect(afterNight?.state).toBe("quality_gate");

    // 2) Caller-forged reviewApproved: true with missing/whitespace, invented, pending, rejected, or another member's reviewItemId must be refused even during daytime
    clock.set(WED_14_NYC);
    for (const badReviewId of ["   ", "rev-item-invented", "rev-item-pending", "rev-item-rejected", "rev-item-other-member"]) {
      const badRes = await staffPost("/matchmakers/tickets/tkt-win-1/transition", {
        state: "warm_invite",
        reviewApproved: true,
        reviewItemId: badReviewId,
        warmInviteGate: validGate,
      });
      expect(badRes.status, badReviewId).toBe(403);
      expect(await badRes.json(), badReviewId).toMatchObject({ ok: false, reason: "review_and_quality_gate_required" });
    }

    // 3) At 14:00 NYC local time with persisted approved reviewItemId bound to this member and eligible member/prospect, warm_invite succeeds
    const dayRes = await staffPost("/matchmakers/tickets/tkt-win-1/transition", {
      state: "warm_invite",
      reviewItemId: "rev-item-approved",
      warmInviteGate: validGate,
    });
    expect(dayRes.status).toBe(200);
    const dayJson = await dayRes.json() as { ok: boolean; ticket: { state: string }; inviteScript?: string };
    expect(dayJson.ok).toBe(true);
    expect(dayJson.ticket.state).toBe("warm_invite");
    expect(typeof dayJson.inviteScript).toBe("string");
  });

  test("blocks safety-held, quarantined, and verify:age:fail ticket owners on transition/scout while allowing close", async () => {
    clock.set(WED_14_NYC);
    const held = await seedAdultMember(sql, svc, { memberId: "m-held-1", phone: "+12125550102", name: "Nora", nowMs: WED_14_NYC });
    await sql`
      insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at)
      values (${held.personId}::uuid, 'love', ${randomUUID()}::uuid, ${new Date(WED_14_NYC)})
    `;
    const ageFail = await seedAdultMember(sql, svc, { memberId: "m-agefail-1", phone: "+12125550103", name: "Sam", nowMs: WED_14_NYC });
    await sql.begin(async tx => {
      await tx`select set_config('app.app_id', 'love', true), set_config('app.current_app', 'love', true)`;
      await tx`
        insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from)
        values ('love', 'm-agefail-1:verify:age', 'm-agefail-1', 'fact', 'age check failed', '{verify:age:fail}'::text[], 'agent_private', 'vouched', 'staff', 1, 'confirmed', ${new Date(WED_14_NYC)})
      `;
    });

    for (const [tktId, memberId] of [["tkt-held-1", "m-held-1"], ["tkt-agefail-1", "m-agefail-1"]] as const) {
      expect(await svc.meetup.upsertSourcingTicket("love", {
        id: tktId, city: "nyc", appId: "love", memberId,
        assignedPersonaId: "nyc-f", state: "brief_review", nowMs: WED_14_NYC,
      })).toEqual({ ok: true, id: tktId });

      const prevFeedCalls = mockFeedCalls;
      const scoutRes = await staffPost(`/matchmakers/tickets/${tktId}/scout`, { platform: "hinge", limit: 1 });
      expect(scoutRes.status).toBe(403);
      expect(await scoutRes.json()).toMatchObject({ ok: false, reason: "member_ineligible" });
      expect(mockFeedCalls).toBe(prevFeedCalls);

      const transRes = await staffPost(`/matchmakers/tickets/${tktId}/transition`, { state: "scouting" });
      expect(transRes.status).toBe(403);
      expect(await transRes.json()).toMatchObject({ ok: false, reason: "member_ineligible" });

      // Closing an ineligible member's ticket must still succeed
      const closeRes = await staffPost(`/matchmakers/tickets/${tktId}/transition`, {
        state: "closed",
        closedReason: "member_safety_blocked",
      });
      expect(closeRes.status).toBe(200);
      expect((await closeRes.json() as { ticket: { state: string } }).ticket.state).toBe("closed");
    }
  });

  test("rejects scouting closed tickets and unknown platforms on POST /matchmakers/tickets/:id/scout", async () => {
    clock.set(WED_14_NYC);
    await seedAdultMember(sql, svc, { memberId: "m-scout-1", phone: "+12125550104", name: "Lia", nowMs: WED_14_NYC });
    expect(await svc.meetup.upsertSourcingTicket("love", {
      id: "tkt-scout-open", city: "nyc", appId: "love", memberId: "m-scout-1",
      assignedPersonaId: "nyc-f", state: "brief_review", nowMs: WED_14_NYC,
    })).toEqual({ ok: true, id: "tkt-scout-open" });

    const beforePlatformCalls = mockFeedCalls;
    for (const badPlatform of ["evil-site", "__proto__", "constructor", "toString"]) {
      const badPlatformRes = await staffPost("/matchmakers/tickets/tkt-scout-open/scout", { platform: badPlatform });
      expect(badPlatformRes.status, badPlatform).toBe(400);
      expect(await badPlatformRes.json(), badPlatform).toMatchObject({ ok: false, error: "invalid_platform" });
    }
    expect(mockFeedCalls).toBe(beforePlatformCalls);

    // Unknown/non-persisted assignedPersonaId (including legacy "mm-default") is rejected before any feed call
    for (const badPersona of ["mm-default", "nonexistent-persona"]) {
      const badPersonaRes = await staffPost("/matchmakers/tickets/tkt-scout-open/scout", {
        platform: "hinge",
        assignedPersonaId: badPersona,
      });
      expect(badPersonaRes.status, badPersona).toBe(400);
      expect(await badPersonaRes.json(), badPersona).toMatchObject({ ok: false, error: "persona_not_found" });
    }
    expect(mockFeedCalls).toBe(beforePlatformCalls);

    // Empty existing.assignedPersonaId must never fall back to "mm-default"
    const origGetTicket = svc.meetup.getSourcingTicket.bind(svc.meetup);
    svc.meetup.getSourcingTicket = async (appId, id) => {
      const t = await origGetTicket(appId, id);
      return t && id === "tkt-scout-open" ? { ...t, assignedPersonaId: "" } : t;
    };
    try {
      const missingPersonaRes = await staffPost("/matchmakers/tickets/tkt-scout-open/scout", { platform: "hinge" });
      expect(missingPersonaRes.status).toBe(400);
      expect(await missingPersonaRes.json()).toMatchObject({ ok: false, error: "persona_required" });
      expect(mockFeedCalls).toBe(beforePlatformCalls);
    } finally {
      svc.meetup.getSourcingTicket = origGetTicket;
    }

    expect(await svc.meetup.upsertSourcingTicket("love", {
      id: "tkt-scout-closed", city: "nyc", appId: "love", memberId: "m-scout-1",
      assignedPersonaId: "nyc-f", state: "closed", nowMs: WED_14_NYC,
    })).toEqual({ ok: true, id: "tkt-scout-closed" });

    const prevFeedCalls = mockFeedCalls;
    const closedScoutRes = await staffPost("/matchmakers/tickets/tkt-scout-closed/scout", { platform: "hinge" });
    expect(closedScoutRes.status).toBe(409);
    expect(await closedScoutRes.json()).toMatchObject({ ok: false, reason: "ticket_not_scoutable" });
    expect(mockFeedCalls).toBe(prevFeedCalls);

    // Valid open ticket without explicit assignedPersonaId defaults to ticket.assignedPersonaId ("nyc-f")
    // and maps "bumble-bff" cleanly to DB-valid source_platform "bumble"
    const okScoutRes = await staffPost("/matchmakers/tickets/tkt-scout-open/scout", { platform: "bumble-bff", limit: 1 });
    expect(okScoutRes.status).toBe(200);
    const okScoutJson = await okScoutRes.json() as { ok: boolean; scoutedCount: number; scouted: Array<{ prospectId: string }> };
    expect(okScoutJson.ok).toBe(true);
    expect(okScoutJson.scoutedCount).toBe(1);
    const [storedProspect] = await sql.begin(async tx => {
      await tx`select set_config('app.current_app', 'love', true), set_config('app.app_id', 'love', true)`;
      return tx<{ source_platform: string; assigned_persona_id: string }[]>`
        select source_platform, assigned_persona_id
        from platform.external_prospects
        where id = ${okScoutJson.scouted[0]!.prospectId}
      `;
    });
    expect(storedProspect).toEqual({ source_platform: "bumble", assigned_persona_id: "nyc-f" });
  });

  test("upsertSourcingTicket warm_invite blocks prospects whose phone_hash belongs to an existing member, banned phone, or underage age_floor, and blocks quarantined ticket owners", async () => {
    clock.set(WED_14_NYC);
    const existingMember = await seedAdultMember(sql, svc, { memberId: "m-existing-1", phone: "+12125550105", name: "Owen", nowMs: WED_14_NYC });
    const owner = await seedAdultMember(sql, svc, { memberId: "m-owner-store", phone: "+12125550106", name: "Dana", nowMs: WED_14_NYC });
    const bannedHash = svc.accounts.phoneHash("+12125550107");
    const minorFloorHash = svc.accounts.phoneHash("+12125550108");

    for (const [idx, ph] of [[1, existingMember.phoneHash], [2, bannedHash], [3, minorFloorHash]] as const) {
      const pid = `ep-store-block-${idx}`;
      const dhash = `dedupe-store-block-${idx}`;
      expect(await svc.meetup.upsertExternalProspect("love", {
        id: pid, city: "nyc", sourcePlatform: "hinge", assignedPersonaId: "nyc-f",
        dedupeHash: dhash, phoneHash: ph, statedAge: 28, consentState: "intro_future_optin",
        expiresAt: WED_14_NYC + 7 * DAY,
      })).toEqual({ ok: true, id: pid });
      const tid = `tkt-store-block-${idx}`;
      expect(await svc.meetup.upsertSourcingTicket("love", {
        id: tid, city: "nyc", appId: "love", memberId: "m-owner-store",
        prospectId: pid, prospectDedupeHash: dhash, assignedPersonaId: "nyc-f",
        state: "quality_gate", nowMs: WED_14_NYC,
      })).toEqual({ ok: true, id: tid });
    }
    // Ban & minor floor recorded after prospect was scouted (TOCTOU before warm_invite)
    await sql`
      insert into platform.bans (id, scope, phone_hash, reason, banned_by, at)
      values (${`ban-${randomUUID()}`}, 'phone', ${bannedHash}, 'abuse', 'staff:sec', ${new Date(WED_14_NYC)})
    `;
    await sql`
      insert into platform.age_floor (phone_hash, lowest_age, at)
      values (${minorFloorHash}, 16, ${new Date(WED_14_NYC)})
    `;
    for (const [idx] of [[1], [2], [3]] as const) {
      const pid = `ep-store-block-${idx}`;
      const dhash = `dedupe-store-block-${idx}`;
      const tid = `tkt-store-block-${idx}`;
      const res = await svc.meetup.upsertSourcingTicket("love", {
        id: tid, city: "nyc", appId: "love", memberId: "m-owner-store",
        prospectId: pid, prospectDedupeHash: dhash, assignedPersonaId: "nyc-f",
        state: "warm_invite", warmInviteGate: validGate, nowMs: WED_14_NYC,
      });
      expect(res).toEqual({ ok: false, reason: "quality_gate_failed" });
    }

    // Quarantine owner and verify direct store warm_invite fails even for a clean prospect
    await sql`
      insert into platform.person_safety_quarantine (person_id, origin_app, reason, active, created_at)
      values (${owner.personId}, 'love', 'under_review', true, ${WED_14_NYC})
    `;
    expect(await svc.meetup.upsertExternalProspect("love", {
      id: "ep-clean-quar", city: "nyc", sourcePlatform: "hinge", assignedPersonaId: "nyc-f",
      dedupeHash: "dedupe-clean-quar", statedAge: 28, consentState: "intro_future_optin",
      expiresAt: WED_14_NYC + 7 * DAY,
    })).toEqual({ ok: true, id: "ep-clean-quar" });
    expect(await svc.meetup.upsertSourcingTicket("love", {
      id: "tkt-quar-owner", city: "nyc", appId: "love", memberId: "m-owner-store",
      prospectId: "ep-clean-quar", prospectDedupeHash: "dedupe-clean-quar", assignedPersonaId: "nyc-f",
      state: "quality_gate", nowMs: WED_14_NYC,
    })).toEqual({ ok: true, id: "tkt-quar-owner" });
    expect(await svc.meetup.upsertSourcingTicket("love", {
      id: "tkt-quar-owner", city: "nyc", appId: "love", memberId: "m-owner-store",
      prospectId: "ep-clean-quar", prospectDedupeHash: "dedupe-clean-quar", assignedPersonaId: "nyc-f",
      state: "warm_invite", warmInviteGate: validGate, nowMs: WED_14_NYC,
    })).toEqual({ ok: false, reason: "quality_gate_failed" });
  });
});
