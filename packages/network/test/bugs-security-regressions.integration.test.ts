import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { randomBytes } from "node:crypto";
import { DAY, HOUR, MINUTE, SimClock, defaultLLM, recommenderLLM } from "@thenetwork/core";
import { SQL } from "@thenetwork/core/runtime/postgres";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { DEV_PG_SERVER } from "../../db/dev-pg.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { migrate } from "../../db/migrate.ts";
import { APPS } from "../../platform/src/apps.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { signStripeIdentityWebhookPayload } from "../service/stripe-identity.ts";

const T = 120_000;
const T0 = Date.UTC(2026, 9, 12, 16);
const TURN_SECRET = "bugs-security-turn-secret-0123456789abcdef0123456789";
const ADMIN_TOKEN = "bugs-security-admin-token-0123456789abcdef0123456789";
const STRIPE_SECRET = "sk_test_staging_launch_integration_key";
const STRIPE_WEBHOOK_SECRET = "whsec_staging_launch_integration_secret_0123456789";
const LINE = "+12125550160";

describe.skipIf(!pgAvailable)("Bugs & security regressions (isolated Postgres)", () => {
  let url: string;
  let sql: SQL;
  let service: NetworkService;
  let clock: SimClock;

  beforeAll(async () => {
    url = await migratedDb("bugs_security_reg");
    sql = new SQL({ url, max: 4 });
    clock = new SimClock(T0);
    service = new NetworkService({
      url,
      clock,
      env: {
        PLATFORM_ENV: "dev",
        SERVICE_TURN_SECRET: TURN_SECRET,
        STRIPE_SECRET_KEY: STRIPE_SECRET,
        STRIPE_IDENTITY_WEBHOOK_SECRET: STRIPE_WEBHOOK_SECRET,
      },
      stripeIdentityFetch: (async () => Response.json({
        id: "vs_test_staging_launch_01",
        status: "requires_input",
        url: "https://verify.stripe.com/start/test_staging_launch_01",
      })) as typeof fetch,
      networks: [
        { id: "ntwrk:nyc", matchingEnabled: false },
        { id: "ntwrk:sf", matchingEnabled: false },
        { id: "friendship:nyc", matchingEnabled: false },
        { id: "friendship:sf", matchingEnabled: false },
        { id: "love:nyc", matchingEnabled: false },
        { id: "career:nyc", matchingEnabled: false },
      ],
      tokens: `admin@ntwrk:${ADMIN_TOKEN},admin@friendship:${ADMIN_TOKEN}`,
      adapter: (_net, rt) => new BlooioAdapter({
        app: rt.app.id,
        city: rt.city,
        from: LINE,
        clock,
        env: {},
        log: () => {},
        provider: {
          kind: "sim",
          send: async request => ({ providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" }),
        },
      }),
      notify: false,
      log: () => {},
      publicApi: { minStartMs: 0, minVerifyMs: 0, otp: { name: "fake", send: async () => ({ code: "123456" }) } },
    });
    await service.start();
  }, T);

  afterAll(async () => {
    await service?.close();
    await sql?.close();
    if (url) await dropDb(url);
  });

  const postTurn = async (payload: Record<string, unknown>) => {
    const body = JSON.stringify(payload);
    const headers = await svcSign(TURN_SECRET, {
      method: "POST",
      path: "/internal/turn",
      id: String(payload.messageId),
      body,
      nowS: Math.floor(clock.now() / 1000),
    });
    return service.fetch(new Request("http://localhost/internal/turn", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body,
    }));
  };

  const postReceipt = async (payload: Record<string, unknown>) => {
    const body = JSON.stringify(payload);
    const headers = await svcSign(TURN_SECRET, {
      method: "POST",
      path: "/internal/turn-receipt",
      id: `${String(payload.messageId)}:receipt`,
      body,
      nowS: Math.floor(clock.now() / 1000),
    });
    return service.fetch(new Request("http://localhost/internal/turn-receipt", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body,
    }));
  };

  const turn = (id: string, from: string, text: string, extra: Record<string, unknown> = {}) => ({
    messageId: id,
    channel: "blooio",
    from,
    to: LINE,
    text,
    transport: "imessage",
    receivedAt: clock.now(),
    ...extra,
  });

  test("1. real /internal/turn-receipt binds provider_message_ids on ask: so quote-replying enrolls and declines cleanly", async () => {
    const enrollPhone = "+12125558101";
    clock.advance(MINUTE);
    expect((await postTurn(turn("qr-hello-1", enrollPhone, "JOIN NETWORK"))).status).toBe(200);
    clock.advance(MINUTE);
    const joinRes = await postTurn(turn("qr-join-1", enrollPhone, "Sam, 29, New York"));
    expect(joinRes.status).toBe(200);
    const joined = await joinRes.json() as { outcome: string; replyIds: string[]; replies: string[] };
    expect(joined.outcome).toBe("handled");
    // Single combined ask: reply so bindReplyParents(delivery, 1, providerIds.length) binds provider_message_ids!
    expect(joined.replyIds).toHaveLength(1);
    expect(joined.replyIds[0]).toMatch(/^ask:in:blooio:qr-join-1$/);

    const receiptRes = await postReceipt({
      messageId: "qr-join-1",
      channel: "blooio",
      replyIds: joined.replyIds,
      outcome: "accepted",
      providerMessageIds: ["blooio_ask_msg_001"],
      historyRecorded: true,
    });
    expect(receiptRes.status).toBe(200);

    const [outbound] = await sql<{ provider_message_ids: string[] | null }[]>`
      select provider_message_ids from platform.outbound where id = ${joined.replyIds[0]!}
    `;
    expect(outbound?.provider_message_ids).toEqual(["blooio_ask_msg_001"]);

    // Quote-reply directly to blooio_ask_msg_001 with "friends" -> enrolls cleanly in friendship!
    clock.advance(MINUTE);
    const replyRes = await postTurn(turn("qr-accept-1", enrollPhone, "friends", { replyToMessageId: "blooio_ask_msg_001" }));
    expect(replyRes.status).toBe(200);
    expect(await sql`select app_id from platform.consent_events where e164 = ${enrollPhone} and source = 'looking_for'`).toEqual([
      { app_id: "friendship" },
    ]);

    // Second user quote-replies "No thanks, not now." to their bound ask: -> cleanly declines!
    const declinePhone = "+12125558102";
    clock.advance(MINUTE);
    await postTurn(turn("qr-hello-2", declinePhone, "JOIN NETWORK"));
    clock.advance(MINUTE);
    const join2 = await (await postTurn(turn("qr-join-2", declinePhone, "Kai, 30, San Francisco"))).json() as { replyIds: string[] };
    expect(join2.replyIds).toHaveLength(1);
    expect((await postReceipt({
      messageId: "qr-join-2",
      channel: "blooio",
      replyIds: join2.replyIds,
      outcome: "accepted",
      providerMessageIds: ["blooio_ask_msg_002"],
      historyRecorded: true,
    })).status).toBe(200);

    clock.advance(MINUTE);
    const declineRes = await postTurn(turn("qr-decline-2", declinePhone, "No thanks, not now.", { replyToMessageId: "blooio_ask_msg_002" }));
    expect(declineRes.status).toBe(200);
    const declinedBody = await declineRes.json() as { reason: string; replies: string[] };
    expect(declinedBody.reason).toBe("membership_status");
    expect(declinedBody.replies[0]).toMatch(/no lane turned on yet/i);
    expect(declinedBody.replies[0]).not.toMatch(/solo idea|another service/i);
    expect(await service.people.getPending(service.accounts.phoneHash(declinePhone), "looking_for")).toBeUndefined();
  }, T);

  test("2. bare 'both' / 'all' never hijacks active interviews or probes into the service-choice blurb", async () => {
    const phone = "+12125558103";
    const say = async (id: string, text: string) => {
      clock.advance(MINUTE);
      const res = await postTurn(turn(id, phone, text));
      expect(res.status).toBe(200);
      return res.json() as Promise<{ app: string; outcome: string; reason?: string; replies?: string[] }>;
    };
    await say("both-1", "JOIN NETWORK");
    await say("both-2", "Devon, 29, New York");
    await say("both-3", "No thanks, not now.");
    // After skipping, member is onboarded (active) and bare "both" never hijacks into service-choice blurb
    await say("both-4", "I live in Brooklyn and like running and coffee.");
    await say("both-5", "Tuesday evenings");
    const afterSkip = await say("both-6", "both");
    expect(afterSkip.reason).not.toBe("membership_status");
    expect((afterSkip.replies ?? []).join(" ")).not.toMatch(/Friends is for hangouts|Friendship is for activities/i);

    // Also verify bare "both" inside an active lane interview ("small groups or one-on-one?") answers cleanly
    const phone2 = "+12125558113";
    const say2 = async (id: string, text: string) => {
      clock.advance(MINUTE);
      const res = await postTurn(turn(id, phone2, text));
      expect(res.status).toBe(200);
      return res.json() as Promise<{ app: string; outcome: string; reason?: string; replies?: string[] }>;
    };
    await say2("both-a1", "JOIN NETWORK");
    await say2("both-a2", "Alex, 29, New York");
    await say2("both-a3", "friends");
    await say2("both-a4", "I live in Brooklyn and like running and coffee.");
    await say2("both-a5", "Tuesday evenings");
    const interviewAnswer = await say2("both-a6", "both");
    expect(interviewAnswer.reason).not.toBe("membership_status");
    expect((interviewAnswer.replies ?? []).join(" ")).not.toMatch(/Friends is for hangouts|Friendship is for activities/i);
  }, T);

  test("3. PLAN FOR ME and ANOTHER PLAN use real solo-concierge engine and do not repeat the last plan", async () => {
    const phone = "+14155558104";
    const say = async (id: string, text: string) => {
      clock.advance(MINUTE);
      const res = await postTurn(turn(id, phone, text));
      expect(res.status).toBe(200);
      return res.json() as Promise<{ reason: string; replies: string[] }>;
    };
    await say("solo-1", "JOIN NETWORK");
    await say("solo-2", "Maya, 31, San Francisco");

    // Seed two real public SF events so solo-concierge serves real event plans and ANOTHER PLAN rotates!
    const evStart1 = clock.now() + 24 * HOUR;
    const evStart2 = clock.now() + 48 * HOUR;
    await sql`
      insert into platform.public_events
        (id, source, source_event_id, city, area, title, description, venue_name, lat, lng, starts_at, ends_at, url, tags, category, solo_all_ages, published_at, expires_at)
      values
        ('sf-ev-1', 'sf_parks', 'src-1', 'sf', 'mission', 'Mission Botanical Sketch Walk', 'Community sketch session', 'Dolores Park', 37.7596, -122.4269, ${new Date(evStart1)}, ${new Date(evStart1 + 2 * HOUR)}, 'https://sfrecpark.org/sketch-1', ${sql.array(["art", "all ages"], "TEXT")}, 'social', true, ${new Date(clock.now() - HOUR)}, ${new Date(evStart1 + 2 * HOUR)}),
        ('sf-ev-2', 'sf_parks', 'src-2', 'sf', 'hayes_valley', 'Hayes Valley Outdoor Jazz', 'Live outdoor jazz', 'Patricia Green', 37.7764, -122.4242, ${new Date(evStart2)}, ${new Date(evStart2 + 2 * HOUR)}, 'https://sfrecpark.org/jazz-2', ${sql.array(["music", "all ages"], "TEXT")}, 'social', true, ${new Date(clock.now() - HOUR)}, ${new Date(evStart2 + 2 * HOUR)})
      on conflict (id) do nothing
    `.catch(() => {});

    const first = await say("solo-3", "PLAN FOR ME");
    expect(first.reason).toBe("solo_events");
    expect(first.replies).toHaveLength(1);
    // Must come from real solo-concierge (event or real SF venue), NOT the static photo-walk stub!
    expect(first.replies[0]).not.toMatch(/find three details in the same color/i);

    const second = await say("solo-4", "ANOTHER PLAN");
    expect(second.reason).toBe("solo_events");
    expect(second.replies).toHaveLength(1);
    expect(second.replies[0]).not.toBe(first.replies[0]);
  }, T);

  test("4. SHOW MY NETWORK PROFILE includes saved entity_tags, redLines, availability, active lanes, and active intents", async () => {
    const phone = "+12125558105";
    clock.advance(MINUTE);
    expect((await postTurn(turn("prof-join-1", phone, "JOIN NETWORK"))).status).toBe(200);
    clock.advance(MINUTE);
    expect((await postTurn(turn("prof-join-2", phone, "Jordan, 32, New York"))).status).toBe(200);
    const person = (await service.accounts.personFor(phone))!;
    const membership = (await service.people.getMembership(person.id, "ntwrk"))!;
    const memberId = membership.memberId;

    await service.people.putMembership({
      ...membership,
      profile: {
        ...membership.profile,
        about: "Product builder into espresso and morning runs.",
        interests: ["running", "espresso"],
      },
    });
    await sql`
      update platform.memberships
      set profile = profile || ${sql.json({ redLines: ["no alcohol venues"] })}
      where app_id = 'ntwrk' and member_id = ${memberId}
    `;

    await service.people.setMemberDomain({
      personId: person.id,
      domain: "friendship",
      enabled: true,
      originBrand: "ntwrk",
      source: "onboarding",
      at: clock.now(),
    });
    await sql.begin(async tx => {
      await tx`select set_config('app.app_id', 'ntwrk', true)`;
      await tx`
        insert into network.entity_tags
          (app_id, member_id, entity_type, entity_id, tag_id, facet, polarity, filter_mode, privacy_scope, provenance, confidence_pm, confirmed_by_member)
        values
          ('ntwrk', ${memberId}, 'member', ${memberId}, 'interest:climbing', 'interest', 'has', 'soft', 'shareable', 'explicit_user', 1000, true)
      `;
      await tx`
        insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, confidence, status)
        values
          ('ntwrk', ${`${memberId}:avail:1`}, ${memberId}, 'availability_pattern', 'weekday evenings and Saturday mornings', ${sql.array(["free:weekday_eve"], "TEXT")}, 'agent_private', 'said', 0.9, 'confirmed'),
          ('ntwrk', ${`${memberId}:bound:1`}, ${memberId}, 'boundary', 'daytime meetups preferred', ${sql.array(["redline:daytime_only"], "TEXT")}, 'agent_private', 'said', 0.9, 'confirmed')
      `;
      await tx`
        insert into network.intents (app_id, id, member_id, category, objective, status, created_at)
        values ('ntwrk', ${`${memberId}:intent:1`}, ${memberId}, 'social', 'Find a climbing crew in Brooklyn', 'active', ${new Date(clock.now())})
      `;
    });

    clock.advance(MINUTE);
    const res = await postTurn(turn("prof-1", phone, "SHOW MY NETWORK PROFILE verbatim"));
    expect(res.status).toBe(200);
    const body = (await res.json() as { replies: string[] }).replies[0]!;
    expect(body).toContain("Jordan");
    expect(body).toContain("Active lanes:");
    expect(body).toContain("Tags:");
    expect(body).toContain("Red lines:");
    expect(body).toContain("no alcohol venues");
    expect(body).toContain("daytime meetups preferred");
    expect(body).toContain("Availability:");
    expect(body).toContain("weekday evenings");
    expect(body).toContain("Active intents:");
    expect(body).toContain("Find a climbing crew in Brooklyn");
    expect(body.length).toBeLessThanOrEqual(1600);
  }, T);

  test("5. requestHome preserves SMS attribution across missing home city prompt", async () => {
    const phone = "+12125558106";
    clock.advance(MINUTE);
    expect((await postTurn(turn("attr-1", phone, "JOIN NETWORK [ref:nyc_home_qr_42]"))).status).toBe(200);
    clock.advance(MINUTE);
    // Missing home city triggers requestHome -> must retain mergedSmsAttribution in pending_texts!
    const askHome = await postTurn(turn("attr-2", phone, "Alex, 30"));
    expect(askHome.status).toBe(200);
    clock.advance(MINUTE);
    const joined = await postTurn(turn("attr-3", phone, "New York"));
    expect(joined.status).toBe(200);

    const rows = await sql<{ qr_code: string | null; utm_campaign: string | null; entry_surface: string }[]>`
      select qr_code, utm_campaign, entry_surface from platform.signup_attribution
      where app_id = 'ntwrk' and entry_surface = 'sms'
      order by attributed_at desc limit 1
    `;
    expect(rows.length).toBe(1);
    expect(rows[0]!.qr_code ?? rows[0]!.utm_campaign).toBeTruthy();
  }, T);

  test("6. Odi reliability deadlock: 30-day rolling time decay, member dispute reply, and staff clear route", async () => {
    const phone = "+12125558107";
    clock.advance(MINUTE);
    expect((await postTurn(turn("rel-join-1", phone, "JOIN NETWORK"))).status).toBe(200);
    clock.advance(MINUTE);
    expect((await postTurn(turn("rel-join-2", phone, "Odi, 30, New York"))).status).toBe(200);
    const person = (await service.accounts.personFor(phone))!;
    const memberId = (await service.people.getMembership(person.id, "ntwrk"))!.memberId;
    const strikeAt = clock.now();

    // Seed 5 strikes (RelCoolOff) at strikeAt
    await service.accounts.upsertMemberReliability({
      personId: person.id,
      phoneHash: service.accounts.phoneHash(phone),
      strikes: 5,
      cleanStreak: 0,
      at: strikeAt,
    });

    // Staff inspect shows RelCoolOff with 30-day automatic recovery timeline
    const statusBefore = await service.fetch(new Request(`http://localhost/apps/ntwrk/members/${encodeURIComponent(memberId)}/reliability`, {
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    }));
    expect(statusBefore.status).toBe(200);
    const beforeJson = await statusBefore.json() as { ok: true; reliability: { effectiveStrikes: number; tier: string; inCoolOff: boolean; daysUntilCoolOffLifts: number } };
    expect(beforeJson.reliability).toMatchObject({
      effectiveStrikes: 5,
      tier: "RelCoolOff",
      inCoolOff: true,
      daysUntilCoolOffLifts: 30,
    });

    // Member texts DISPUTE NO-SHOW -> gets clear confirmation + automatic expiry timeline
    clock.advance(MINUTE);
    const disputeRes = await postTurn(turn("rel-dispute-1", phone, "DISPUTE NO-SHOW"));
    expect(disputeRes.status).toBe(200);
    const disputeJson = await disputeRes.json() as { replies: string[] };
    expect(disputeJson.replies[0]).toMatch(/dispute/i);
    expect(disputeJson.replies[0]).toMatch(/30 clean days/i);

    // Advance 30 clean days -> automatic rolling decay steps 5 -> 4 (RelConfirmRequired, deadlock broken!)
    clock.advance(30 * DAY);
    const statusDecayed = await service.fetch(new Request(`http://localhost/apps/ntwrk/members/${encodeURIComponent(memberId)}/reliability`, {
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    }));
    expect(statusDecayed.status).toBe(200);
    const decayedJson = await statusDecayed.json() as { reliability: { effectiveStrikes: number; tier: string; inCoolOff: boolean } };
    expect(decayedJson.reliability).toMatchObject({
      effectiveStrikes: 4,
      tier: "RelConfirmRequired",
      inCoolOff: false,
    });

    // Staff clears remaining strikes via POST /apps/ntwrk/reliability/clear
    const clearRes = await service.fetch(new Request("http://localhost/apps/ntwrk/reliability/clear", {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ memberId, mode: "clear_all", note: "Verified mistaken no-show report with host" }),
    }));
    expect(clearRes.status).toBe(200);
    const cleared = await clearRes.json() as { ok: true; after: { effectiveStrikes: number; tier: string } };
    expect(cleared.after).toMatchObject({ effectiveStrikes: 0, tier: "RelOk" });
  }, T);

  test("a no-show dispute written as a sentence is logged for support review", async () => {
    const phone = "+12125558121";
    clock.advance(MINUTE);
    expect((await postTurn(turn("rel-say-join-1", phone, "JOIN NETWORK"))).status).toBe(200);
    clock.advance(MINUTE);
    expect((await postTurn(turn("rel-say-join-2", phone, "Noa, 30, New York"))).status).toBe(200);
    const person = (await service.accounts.personFor(phone))!;
    const memberId = (await service.people.getMembership(person.id, "ntwrk"))!.memberId;
    await service.accounts.upsertMemberReliability({
      personId: person.id, phoneHash: service.accounts.phoneHash(phone), strikes: 5, cleanStreak: 0, at: clock.now(),
    });
    const logged = async () => (await service.audit.list({ targetId: memberId, actions: ["member_reliability_dispute"] })).length;
    expect(await logged()).toBe(0);
    for (const [i, text] of ["I want to dispute my no-show", "The no-show was a mistake"].entries()) {
      clock.advance(MINUTE);
      const res = await postTurn(turn(`rel-say-${i}`, phone, text));
      expect(res.status).toBe(200);
      const { replies } = await res.json() as { replies: string[] };
      expect(replies[0]).toContain("logged your mistaken no-show dispute for support review (5 active strikes)");
      expect(await logged()).toBe(i + 1);
    }
  }, T);

  test("7. migration 0139 enforces timezone-aware month window and 0136 guard aborts on non-empty corp.* table", async () => {
    // 0139 timezone-aware CHECK: SF gathering with month='2026-10' and starts_at in November America/Los_Angeles MUST fail!
    const novStart = new Date(Date.UTC(2026, 10, 5, 20, 0, 0));
    const novEnd = new Date(Date.UTC(2026, 10, 5, 22, 0, 0));
    await expect(sql.begin(async tx => {
      await tx`select set_config('app.app_id', 'friendship', true)`;
      await tx`
        insert into network.monthly_gatherings
          (app_id, id, city, month, venue_kind, venue_ref, venue_name, starts_at, ends_at, capacity, status, revision, created_by, created_at)
        values
          ('friendship', '11111111-1111-4111-8111-111111111111', 'sf', '2026-10', 'curated', 'sf-1', 'Park', ${novStart}, ${novEnd}, 12, 'draft', 0, 'ops', ${new Date(Date.UTC(2026, 9, 1))})
      `;
    })).rejects.toThrow(/monthly_gatherings_month_window_check/);

    // 0136 guard on non-empty corp.* table in a scratch DB
    const basePg = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || `${DEV_PG_SERVER}/network`;
    const scratchName = `tn_corp_guard_${randomBytes(4).toString("hex")}`;
    const adminUrl = new URL(basePg);
    adminUrl.pathname = "/postgres";
    const admin = new SQL({ url: adminUrl.toString(), max: 1 });
    try {
      await admin.unsafe(`create database ${scratchName}`);
      const scratchUrl = new URL(basePg);
      scratchUrl.pathname = `/${scratchName}`;
      const scratchSql = new SQL({ url: scratchUrl.toString(), max: 1 });
      try {
        await scratchSql.unsafe("create schema corp; create table corp.treasury_ledger (id integer primary key); insert into corp.treasury_ledger values (1);");
      } finally {
        await scratchSql.close();
      }
      await expect(migrate(scratchUrl.toString())).rejects.toThrow(/Cannot confirm corp\.treasury_ledger is empty/);
    } finally {
      await admin.unsafe(`drop database if exists ${scratchName} with (force)`).catch(() => {});
      await admin.close();
    }
  }, T);

  test("8. Cerebras Qwen 3.8 27B provider selects cleanly via env without breaking default Surplus config", () => {
    const env = {
      DEFAULT_LLM_PROVIDER: "cerebras",
      RECOMMENDER_PROVIDER: "cerebras",
      CEREBRAS_API_KEY: "csk-test-cerebras-key",
    };
    const def = defaultLLM({ env });
    const rec = recommenderLLM({ env });
    expect(def.cacheId).toContain('"model":"qwen-3.8-27b"');
    expect(def.cacheId).toContain("https://api.cerebras.ai/v1");
    expect(rec.cacheId).toContain('"model":"qwen-3.8-27b"');
  });

  test("9. staging launch wires: default 18+ age launch policy + mounted Stripe Identity start & webhook routes", async () => {
    // (a) Default launch policy (NETWORK_ALLOW_MINORS unset) enforces 18+ adults only
    const appRes = await service.publicFetch(new Request("http://localhost:5101/api/app", {
      headers: { host: "localhost:5101" },
    }));
    expect(appRes.status).toBe(200);
    const appInfo = await appRes.json() as { minJoinAge: number };
    expect(appInfo.minJoinAge).toBe(18);

    // 16-year-old SMS join is declined cleanly under 18+ default policy
    const minorPhone = "+12125558199";
    clock.advance(MINUTE);
    expect((await postTurn(turn("minor-launch-1", minorPhone, "JOIN FRIENDS"))).status).toBe(200);
    clock.advance(MINUTE);
    const minorJoin = await (await postTurn(turn("minor-launch-2", minorPhone, "Taylor, 16, New York"))).json() as { reason: string; replies: string[] };
    expect(minorJoin.replies.join(" ")).toContain("at least 18");
    expect(await service.accounts.personFor(minorPhone)).toBeUndefined();

    // Staff cannot turn on teen-intros while NETWORK_ALLOW_MINORS is false
    const teenToggle = await service.fetch(new Request("http://localhost/apps/friendship/teen-intros", {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ on: true }),
    }));
    expect(teenToggle.status).toBe(409);
    expect(await teenToggle.json()).toMatchObject({ ok: false, reason: "minors_disabled_by_launch_policy" });

    // /health exposes agePolicy summary
    const healthRes = await service.fetch(new Request("http://localhost/health", {
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    }));
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toMatchObject({
      agePolicy: { allowMinors: false, minJoinAge: 18, teenFriendshipIntrosAllowed: false },
    });

    // (b) Mounted POST /api/verify/identity/start requires web_sessions auth
    const unauthStart = await service.publicFetch(new Request("http://localhost:5101/api/verify/identity/start", {
      method: "POST",
      headers: { host: "localhost:5101", origin: "http://localhost:5101", "content-type": "application/json" },
      body: JSON.stringify({ returnUrl: "https://ntwrk.party/connect" }),
    }));
    expect(unauthStart.status).toBe(401);

    // Adult joins via OTP + web_sessions cookie, starts Stripe Identity verification
    const adultPhone = "+12125558188";
    const apiReq = (method: string, path: string, body?: unknown, cookie?: string) =>
      service.publicFetch(new Request(`http://localhost:5101${path}`, {
        method,
        headers: {
          host: "localhost:5101",
          origin: "http://localhost:5101",
          ...(method === "POST" ? { "content-type": "application/json" } : {}),
          ...(cookie ? { cookie } : {}),
        },
        ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}),
      }));

    expect((await apiReq("POST", "/api/auth/otp/start", { phone: adultPhone })).status).toBe(200);
    const verifyRes = await apiReq("POST", "/api/auth/otp/verify", { phone: adultPhone, code: "123456" });
    expect(verifyRes.status).toBe(200);
    const sid = verifyRes.headers.getSetCookie()[0]!.split(";")[0]!;
    expect((await apiReq("POST", "/api/join", {
      firstName: "Avery",
      birthdate: "1994-06-15",
      homeCity: "nyc",
      consent: { sms: true, wording: APPS.ntwrk.consent.text },
    }, sid)).status).toBe(200);

    const startRes = await apiReq("POST", "/api/verify/identity/start", {
      returnUrl: "https://ntwrk.party/connect?verified=1",
    }, sid);
    expect(startRes.status).toBe(200);
    expect(await startRes.json()).toMatchObject({
      ok: true,
      sessionId: "vs_test_staging_launch_01",
      url: "https://verify.stripe.com/start/test_staging_launch_01",
    });

    // (c) Mounted POST /webhooks/stripe-identity rejects bad sig, accepts valid signed verified event & writes FORCE RLS facets
    const person = (await service.accounts.personFor(adultPhone))!;
    const membership = (await service.people.getMembership(person.id, "ntwrk"))!;
    const webhookPayload = JSON.stringify({
      id: "evt_staging_launch_01",
      type: "identity.verification_session.verified",
      data: {
        object: {
          id: "vs_test_staging_launch_01",
          status: "verified",
          metadata: { person_id: person.id, app_id: "ntwrk", member_id: membership.memberId },
          verified_outputs: { dob: { year: 1994, month: 6, day: 15 } },
        },
      },
    });
    const badWebhook = await service.fetch(new Request("http://localhost/webhooks/stripe-identity", {
      method: "POST",
      headers: { "content-type": "application/json", "stripe-signature": "t=1,v1=deadbeef" },
      body: webhookPayload,
    }));
    expect(badWebhook.status).toBe(401);

    const goodSig = signStripeIdentityWebhookPayload(webhookPayload, STRIPE_WEBHOOK_SECRET, Math.floor(clock.now() / 1000));
    const goodWebhook = await service.fetch(new Request("http://localhost/webhooks/stripe-identity", {
      method: "POST",
      headers: { "content-type": "application/json", "stripe-signature": goodSig },
      body: webhookPayload,
    }));
    expect(goodWebhook.status).toBe(200);
    expect(await goodWebhook.json()).toMatchObject({
      received: true,
      handled: true,
      duplicate: false,
      outcome: "verified_adult",
      ageTag: "verify:age:pass",
      livenessTag: "verify:liveness:pass",
    });

    const verifyFacets = await sql.begin(async tx => {
      await tx`select set_config('app.app_id', 'ntwrk', true)`;
      return tx<{ id: string; tags: string[] }[]>`
        select id, tags from network.facets
        where app_id = 'ntwrk' and member_id = ${membership.memberId} and id like ${`${membership.memberId}:verify:%`}
        order by id`;
    });
    expect(verifyFacets.map(f => f.tags[0])).toEqual(["verify:age:pass", "verify:liveness:pass"]);
  }, T);
});
