// The service as the platform's text channel and backend (founder decisions of 2026-10-08, PRD 40.3,
// audit 2026-10-08 network-service-*, platform-*): one line for every app, joins with no keyword,
// STOP versus leave, the lowest age across apps, restarts, the row-level security role, the consent
// ledger on every send, and the production boot checks. Postgres in a database of its own per test
// process. Nothing is sent: dry-run adapters, or Blooio with a fake provider; OTP codes come from a fake.
import { setTimeout as sleep } from "node:timers/promises";
import { findExecutable, spawnProcess } from "../../core/src/runtime/process.ts";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { DAY, HOUR, MINUTE, SimClock } from "@thenetwork/core";
import { signBlooioPayload } from "../../blooio/src/blooio/webhook.ts";
import type { SendRequest } from "../../blooio/src/types.ts";
import { cloneTestDb, DEV_PG_PORT, devPgUp } from "../../db/dev-pg.ts";
import { APPS, POWERED_BY, type AppId } from "../../platform/src/apps.ts";
import { lastEvents, resolveConsent } from "../../platform/src/consent.ts";
import type { OtpProvider } from "../../platform/src/otp.ts";
import { BlooioAdapter, DryRunAdapter, type ChannelAdapter, type Delivery, type Outbound } from "../service/channel.ts";
import { enrolledText, LOOKING_FOR_ASK, LOOKING_FOR_ASK_MINOR, NetworkService, WEBHOOK_PATH, type NetworkRuntime, type ServiceOptions } from "../service/service.ts";
import { brandOf, copyFor } from "../src/copy.ts";
import { START } from "./mini.ts";
import { deliveryIdFor } from "../../notify/src/scheduler.ts";
import { loadSnapshot } from "../service/snapshot.ts";

const T = 300_000;
const REPO = resolve(import.meta.dirname, "../../..");
const pgAvailable = ["16", "17", "18"].some(v => existsSync(`/opt/homebrew/opt/postgresql@${v}/bin/pg_ctl`)) || !!findExecutable("pg_ctl");
const USER = process.env.USER ?? "postgres";
const DB = `network_service_platform_test_${process.pid}`;
const ROLE = `svc_rls_test_${process.pid}`;
const ADMIN_URL = `postgres://${USER}@localhost:${DEV_PG_PORT}/postgres`;
const URL_ = `postgres://${USER}@localhost:${DEV_PG_PORT}/${DB}`;
async function admin(q: string, url = ADMIN_URL) { const sql = new SQL({ url, max: 1 }); try { await sql.unsafe("set lock_timeout = '5s'"); await sql.unsafe(q); } finally { await sql.close(); } }

const SECRET = "whsec_shared", APP_SECRET = "whsec_app";
const NETS = [{ id: "ntwrk:nyc" }, { id: "friendship:nyc" }, { id: "love:nyc", matchingEnabled: false }, { id: "career:nyc", matchingEnabled: false }];
let phoneSeq = 0;
/** Fictional numbers only (+1 212 555 01xx). */
const newPhone = () => `+121255501${String(10 + ++phoneSeq).padStart(2, "0")}`;

class FakeOtp implements OtpProvider {
  readonly name = "fake";
  readonly codes = new Map<string, string>();
  sent = 0;
  async send(e164: string) { this.sent++; const code = String(100000 + this.sent * 7919); this.codes.set(e164, code); return { code }; }
}

let sql: SQL;
const open: NetworkService[] = [];
interface Direct { app: string; to: string; body: string }

function service(clock: SimClock, more: Partial<ServiceOptions> = {}) {
  const directs: Direct[] = [];
  const otp = new FakeOtp();
  const s = new NetworkService({
    url: URL_, clock, instance: "platform", log: () => {}, env: { PLATFORM_ENV: "dev", NETWORK_ALLOW_MINORS: "1" }, networks: NETS,
    tokens: "admin:adm-tok,reviewer:rev-tok", webhookSecret: SECRET, webhookSecrets: { friendship: APP_SECRET, love: APP_SECRET },
    network: { seed: 1 }, publicApi: { otp, minStartMs: 0, minVerifyMs: 0 },
    adapter: (_net, rt) => {
      const a = new DryRunAdapter(() => {});
      a.direct = async (to, body) => { directs.push({ app: rt.app.id, to, body }); return "dry_run"; };
      return a;
    },
    ...more,
  });
  open.push(s);
  return { s, directs, otp };
}

let evt = 0;
function webhook(clock: SimClock, from: string, body: string, o: { app?: AppId; id?: number } = {}) {
  const n = o.id ?? ++evt;
  const raw = JSON.stringify({ id: `evt_${n}`, type: "message.received", api_version: "2026-10-01", created_at: clock.now(), organization_id: "org_test",
    data: { message_id: `msg_${n}`, sender: from, chat_id: from, text: body, protocol: "imessage" } });
  return () => new Request(`http://127.0.0.1${WEBHOOK_PATH}${o.app ? `/${o.app}` : ""}`, {
    method: "POST", headers: { "content-type": "application/json", "x-blooio-signature": signBlooioPayload(o.app ? APP_SECRET : SECRET, raw, Math.floor(clock.now() / 1000)) }, body: raw,
  });
}
async function text(s: NetworkService, clock: SimClock, from: string, body: string, o: { app?: AppId } = {}) {
  const res = await s.fetch(webhook(clock, from, body, o)());
  expect(res.status).toBe(200);
  clock.advance(MINUTE);
  return (await res.json()).result as string;
}
const one = async (q: Promise<any[]>): Promise<any> => (await q)[0];
const count = async (q: Promise<any[]>) => (await q)[0].n as number;
const memberOf = async (app: AppId, e164: string) =>
  (await sql`select m.id, m.account_status, m.opted_out, m.age from network.members m join platform.phone_identities ph on ph.person_id = m.person_id where m.app_id = ${app} and ph.e164 = ${e164}`)[0] as { id: string; account_status: string; opted_out: boolean; age: number | null } | undefined;
const outbound = async (member: string) => (await sql`select id, body, type, system, status from network.messages where member_id = ${member} and direction = 'outbound' order by ts, id`) as any[];
const consentOf = async (e164: string, app: AppId) => resolveConsent(lastEvents((await sql`select e164, app_id as app, state, source, extract(epoch from at) * 1000 as at from platform.consent_events where e164 = ${e164} order by id`).map((r: any) => ({ ...r, at: Number(r.at) })), e164, app));
const lowestAge = async (e164: string) => (await sql`select p.lowest_age from platform.people p join platform.phone_identities ph on ph.person_id = p.id where ph.e164 = ${e164}`)[0]?.lowest_age as number | undefined;

/** The public API on the service, as a site calls it (dev host names). */
function site(s: NetworkService, clock: SimClock, otp: FakeOtp) {
  const jar = new Map<AppId, string>();
  const host = (app: AppId) => `localhost:${5101 + ["ntwrk", "love", "career", "friendship"].indexOf(app)}`;
  const call = async (app: AppId, method: string, path: string, b?: unknown) => {
    const res = await s.publicFetch(new Request(`http://127.0.0.1:8790${path}`, {
      method, headers: { host: host(app), "content-type": "application/json", ...(jar.get(app) ? { cookie: jar.get(app)! } : {}) }, ...(b ? { body: JSON.stringify(b) } : {}),
    }));
    const c = res.headers.get("set-cookie");
    if (c) jar.set(app, c.split(";")[0]!);
    return { status: res.status, body: await res.json().catch(() => null) as any };
  };
  const login = async (app: AppId, phone: string) => {
    clock.advance(31_000);
    expect((await call(app, "POST", "/api/auth/otp/start", { phone })).status).toBe(200);
    expect((await call(app, "POST", "/api/auth/otp/verify", { phone, code: otp.codes.get(phone) })).status).toBe(200);
  };
  const join = (app: AppId, age: number, firstName = "Rae") => call(app, "POST", "/api/join", { firstName, age, consent: { sms: true, wording: APPS[app].consent.text } });
  return { call, login, join };
}

describe.skipIf(!pgAvailable)("the service as the platform's channel (Postgres)", () => {
  beforeAll(async () => {
    await devPgUp();
    await admin(`drop database if exists ${DB} with (force)`);
    await admin(`create database ${DB}`);
    sql = new SQL({ url: URL_, max: 2 });
  }, T);
  afterEach(async () => { for (const s of open.splice(0)) await s.close().catch(() => {}); });
  afterAll(async () => {
    for (const s of open) await s.close().catch(() => {});
    await sql?.close();
    await admin(`drop database if exists ${DB} with (force)`).catch(() => {});
    await admin(`drop role if exists ${ROLE}`).catch(() => {});
  });
  const fresh = async () => { await sql?.close(); await cloneTestDb(DB, { skipUp: true }); sql = new SQL({ url: URL_, max: 2 }); };

  test("end to end: one phone joins two apps (by text on the shared line and on the web), STOP stops both, START resumes one, leave forgets one", async () => {
    await fresh();
    const clock = new SimClock(START);
    const { s, otp } = service(clock);
    const web = site(s, clock, otp);
    const p = newPhone();
    expect(await text(s, clock, p, "slop.date")).toBe("join_asked");
    expect(await text(s, clock, p, "Bea, 29")).toBe("joined");
    await web.login("friendship", p);
    expect((await web.join("friendship", 29, "Ana")).status).toBe(200);
    // One person, two memberships, two network members, one opt-in per app.
    expect(await count(sql`select count(*)::int as n from platform.people`)).toBe(1);
    expect((await sql`select app_id, state from platform.memberships order by app_id`).map((r: any) => `${r.app_id}:${r.state}`)).toEqual(["friendship:active", "love:active"]);
    const sl = (await memberOf("love", p))!, fr = (await memberOf("friendship", p))!;
    expect([sl.account_status, fr.account_status]).toEqual(["active", "active"]);
    expect((await sql`select app_id, source from platform.consent_events where e164 = ${p} order by id`).map((r: any) => `${r.app_id}:${r.source}`)).toEqual(["love:inbound_message", "friendship:web_form"]);
    const me = await web.call("friendship", "GET", "/api/me");
    expect(me.status).toBe(200);
    expect(me.body).toEqual({
      app: "friendship",
      signupView: expect.stringMatching(/^[a-f0-9]{64}$/),
      phoneMasked: `+1 •••-•••-${p.slice(-4)}`,
      membership: { state: "active", joinedAt: new Date(clock.now()).toISOString(), firstName: "Ana" },
      smsOptedIn: true,
      canJoin: false,
      participation: { state: "open", from: null, until: null, quietHours: [21, 9] },
      home: { homeCity: "nyc" },
      enabledDomains: ["love", "friendship"],
      availableDomains: ["love", "friendship", "career"],
    });

    // STOP on the shared line: every app, one ledger event for all apps.
    expect(await text(s, clock, p, "STOP")).toBe("handled");
    expect((await sql`select app_id, ref from platform.consent_events where e164 = ${p} and state = 'opted_out'`).map((r: any) => r.app_id)).toEqual([null]);
    expect([await consentOf(p, "love"), await consentOf(p, "friendship")]).toEqual(["opted_out", "opted_out"]);
    expect([(await memberOf("love", p))!.opted_out, (await memberOf("friendship", p))!.opted_out]).toEqual([true, true]);
    // START on love's own line: love only.
    expect(await text(s, clock, p, "START", { app: "love" })).toBe("handled");
    expect([await consentOf(p, "love"), await consentOf(p, "friendship")]).toEqual(["opted_in", "opted_out"]);
    // "leave slop.date": love forgets them; the friendship membership stays (paused by the STOP).
    expect(await text(s, clock, p, "leave slop.date")).toBe("left");
    expect((await sql`select app_id, state from platform.memberships order by app_id`).map((r: any) => `${r.app_id}:${r.state}`)).toEqual(["friendship:paused", "love:removed"]);
    expect(await one(sql`select account_status, name from network.members where id = ${sl.id}`)).toEqual({ account_status: "removed", name: null });
    expect(await count(sql`select count(*)::int as n from network.messages where member_id = ${sl.id}`)).toBe(0);
  }, T);

  test("no keyword: the person joins The Network, is asked what they are looking for, and is enrolled in those apps (each age-checked); a restart in between loses nothing", async () => {
    await fresh();
    const clock = new SimClock(START);
    const a = service(clock);
    const mo = newPhone();
    expect(await text(a.s, clock, mo, "hey there")).toBe("join_asked");
    expect(a.directs.at(-1)).toEqual({ app: "ntwrk", to: mo, body: copyFor(brandOf(APPS.ntwrk)).joinAsk(13) });
    expect(await text(a.s, clock, mo, "Mo, 30")).toBe("joined");
    const nm = (await memberOf("ntwrk", mo))!;
    expect((await outbound(nm.id)).some(m => m.body.includes(LOOKING_FOR_ASK))).toBe(true);
    expect(LOOKING_FOR_ASK).not.toMatch(/friends\.help|slop\.date|peon\.biz|Each app you pick|Message frequency varies/i);
    expect(LOOKING_FOR_ASK).not.toContain(POWERED_BY);
    expect(await count(sql`select count(*)::int as n from platform.pending_texts where kind = 'looking_for'`)).toBe(1);
    await a.s.close();

    // Another process answers: the pending question is in Postgres.
    const b = service(clock);
    expect(await text(b.s, clock, mo, "dating and friends please")).toBe("handled");
    expect((await sql`select app_id, state from platform.memberships m join platform.phone_identities ph on ph.person_id = m.person_id where ph.e164 = ${mo} order by app_id`).map((r: any) => `${r.app_id}:${r.state}`))
      .toEqual(["friendship:active", "love:active", "ntwrk:active"]);
    for (const app of ["friendship", "love"] as AppId[]) expect((await memberOf(app, mo))!).toMatchObject({ account_status: "active", age: 30 });
    expect((await outbound(nm.id)).at(-1).body).toBe(enrolledText([APPS.love, APPS.friendship].sort((x, y) => ["friendship", "love"].indexOf(x.id) - ["friendship", "love"].indexOf(y.id))));
    expect((await outbound(nm.id)).at(-1).body).not.toContain(POWERED_BY);
    expect((await outbound(nm.id)).at(-1).body).not.toMatch(/friends\.help|slop\.date|peon\.biz/i);
    expect(await count(sql`select count(*)::int as n from platform.pending_texts`)).toBe(0);
    // The consent per app names the question the person answered.
    expect((await sql`select app_id, source, wording from platform.consent_events where e164 = ${mo} and source = 'looking_for' order by app_id`).map((r: any) => [r.app_id, r.wording]))
      .toEqual([["friendship", LOOKING_FOR_ASK], ["love", LOOKING_FOR_ASK]]);

    // With dev NETWORK_ALLOW_MINORS=1 (set on line 57), a 15-year-old joins The Network and can enroll in
    // Friendship only (career/love are withheld); under the default v1 launch policy (NETWORK_ALLOW_MINORS=0),
    // under-18 signups are declined. The members carry age 15.
    const kai = newPhone();
    await text(b.s, clock, kai, "hi");
    expect(await text(b.s, clock, kai, "Kai 15")).toBe("joined");
    // The question a minor gets never mentions love or sister domains.
    const kn = (await memberOf("ntwrk", kai))!;
    expect((await outbound(kn.id)).some(m => m.body.includes(LOOKING_FOR_ASK_MINOR))).toBe(true);
    expect(LOOKING_FOR_ASK_MINOR).not.toMatch(/\b(love|work|dating|both)\b|friends\.help|slop\.date|peon\.biz/i);
    for (const t of [LOOKING_FOR_ASK, LOOKING_FOR_ASK_MINOR]) expect(t).toMatch(/right here in this thread/i);
    expect(await text(b.s, clock, kai, "all of these, dating too")).toBe("handled");
    expect((await memberOf("friendship", kai))!).toMatchObject({ account_status: "active", age: 15 });
    expect(await memberOf("career", kai)).toBeUndefined();
    expect(await memberOf("love", kai)).toBeUndefined();
    expect((await outbound(kn.id)).at(-1).body).not.toMatch(/love/);
    expect((await sql`select distinct wording from platform.consent_events where e164 = ${kai} and source = 'looking_for'`).map((r: any) => r.wording)).toEqual([LOOKING_FOR_ASK_MINOR]);
    // A 12-year-old is declined kindly and nothing is stored.
    const kid = newPhone();
    await text(b.s, clock, kid, "hello");
    expect(await text(b.s, clock, kid, "Lu 12")).toBe("under_age");
    expect(await count(sql`select count(*)::int as n from platform.phone_identities where e164 = ${kid}`)).toBe(0);
  }, T);

  test("lowest age across apps: an age stated in chat on one app follows the person to every app and to a later web join", async () => {
    await fresh();
    const clock = new SimClock(START);
    const { s, otp } = service(clock);
    const web = site(s, clock, otp);
    const p = newPhone();
    expect(await text(s, clock, p, "Lee 25", { app: "friendship" })).toBe("joined");
    expect(await text(s, clock, p, "love")).toBe("join_asked");
    expect(await text(s, clock, p, "Lee 25")).toBe("joined");
    // In the friendship chat: "I'm 16 years old" (first person, present tense).
    expect(await text(s, clock, p, "actually I am 16 years old", { app: "friendship" })).toBe("handled");
    expect(await lowestAge(p)).toBe(16);
    expect((await memberOf("love", p))!.age).toBe(16);
    // A later web join with an older age gets the lowest age.
    await web.login("career", p);
    expect((await web.join("career", 30)).status).toBe(200);
    expect((await memberOf("career", p))!.age).toBe(16);
  }, T);

  test("a repeated web join records a lower age across existing memberships without joining twice", async () => {
    await fresh();
    const clock = new SimClock(START);
    const { s, otp } = service(clock);
    const web = site(s, clock, otp);
    const p = newPhone();
    await web.login("friendship", p);
    expect((await web.join("friendship", 30)).status).toBe(200);
    await web.login("love", p);
    expect((await web.join("love", 30)).status).toBe(200);
    const before = await memberOf("love", p);
    const consents = await count(sql`select count(*)::int as n from platform.consent_events where e164 = ${p}`);
    expect((await web.join("love", 16)).status).toBe(200);
    expect(await lowestAge(p)).toBe(16);
    for (const app of ["friendship", "love"] as const) expect((await memberOf(app, p))!.age).toBe(16);
    expect((await memberOf("love", p))!.id).toBe(before!.id);
    expect((await web.join("love", 30)).status).toBe(200);
    expect(await lowestAge(p)).toBe(16);
    expect(await count(sql`select count(*)::int as n from platform.consent_events where e164 = ${p}`)).toBe(consents);
    // A corrected age below the join minimum must not return a successful membership.
    const underAge = await web.join("love", 12);
    expect(underAge.status).toBe(400);
    expect(underAge.body).toMatchObject({ error: "under_age" });
    expect(await lowestAge(p)).toBe(12);

    // spec/memberAge.md, "Resume a confirmed refusal from the durable age"
    expect(await sql`select app_id, state from platform.memberships order by app_id`)
      .toEqual([{ app_id: "friendship", state: "removed" }, { app_id: "love", state: "removed" }]);
    const consentEvents = () => sql`select app_id, state, source from platform.consent_events where e164 = ${p} order by id`;
    const afterDecline = await consentEvents();
    expect(afterDecline).toHaveLength(consents + 2);
    expect(afterDecline.slice(consents)).toEqual([
      { app_id: "friendship", state: "opted_out", source: "join_declined" },
      { app_id: "love", state: "opted_out", source: "join_declined" },
    ]);
    expect((await web.join("love", 30)).status).toBe(400);
    expect(await consentEvents()).toEqual(afterDecline);
  }, T);

  test("a repeated age statement repairs cross-app age propagation after a database failure", async () => {
    await fresh();
    const clock = new SimClock(START);
    const { s, otp } = service(clock);
    const web = site(s, clock, otp);
    const p = newPhone();
    for (const app of ["friendship", "love"] as const) {
      await web.login(app, p);
      expect((await web.join(app, 30)).status).toBe(200);
    }
    // A database failure after the person age commits must be repairable on retry.
    await sql.unsafe(`create function network.fail_age_update() returns trigger language plpgsql as $$
      begin if new.app_id = 'love' and new.age = 16 then raise exception 'age propagation interrupted'; end if; return new; end $$`);
    await sql.unsafe(`create trigger fail_age_update before update on network.members for each row execute function network.fail_age_update()`);
    try {
      await expect(s.accounts.recordAge(p, await s.accounts.personFor(p), 16)).rejects.toThrow("age propagation interrupted");
    } finally {
      await sql.unsafe(`drop trigger fail_age_update on network.members`);
      await sql.unsafe(`drop function network.fail_age_update()`);
    }
    expect(await lowestAge(p)).toBe(16);
    const staleLove = (await memberOf("love", p))!;
    expect(staleLove.age).toBe(30);
    // Matching must already see the canonical minimum, before any retry repairs the app row.
    const snapshot = await s.runtimeFor("love")!.scoped(tx => loadSnapshot(tx, clock.now(), { app: "love" }));
    expect(snapshot.members.find(m => m.id === staleLove.id)?.age).toBe(16);
    // Even a retry with the old age must carry forward the committed lower age.
    expect((await web.join("love", 30)).status).toBe(200);
    for (const app of ["friendship", "love"] as const) expect((await memberOf(app, p))!.age).toBe(16);
  }, T);

  test("SVC-03 an attested adult who says 'I am 12 years old' is held, not deleted: rows stay, other apps treat them as a minor", async () => {
    await fresh();
    const clock = new SimClock(START);
    const { s } = service(clock);
    const p = newPhone();
    expect(await text(s, clock, p, "Dee 30", { app: "friendship" })).toBe("joined");
    expect(await text(s, clock, p, "love")).toBe("join_asked");
    expect(await text(s, clock, p, "Dee 30")).toBe("joined");
    const fr = (await memberOf("friendship", p))!;
    expect(await text(s, clock, p, "I act like I am 12 years old around my nephew", { app: "friendship" })).toBe("handled");
    expect(await lowestAge(p)).toBe(30);
    expect(await text(s, clock, p, "I am 12 years old", { app: "friendship" })).toBe("handled");
    expect(await one(sql`select account_status, name from network.members where id = ${fr.id}`)).toEqual({ account_status: "active", name: "Dee" });
    expect(await count(sql`select count(*)::int as n from network.messages where member_id = ${fr.id} and direction = 'inbound'`)).toBeGreaterThanOrEqual(3);
    expect((await sql`select state from platform.memberships order by app_id`).map((r: any) => r.state)).toEqual(["active", "active"]);
    expect(await count(sql`select count(*)::int as n from network.events where app_id = 'friendship' and type = 'network_log' and payload->>'kind' = 'age_conflict'`)
      + await count(sql`select count(*)::int as n from network.events where app_id = 'friendship' and type = 'age_conflict'`)).toBeGreaterThanOrEqual(1);
    // The other app's member is a minor now (never matched), and still there.
    expect((await memberOf("love", p))!).toMatchObject({ account_status: "active", age: 13 });
  }, T);

  test("the service queue rechecks notification expiry before sending", async () => {
    await fresh();
    const clock = new SimClock(START);
    const { s } = service(clock);
    const phone = newPhone();
    await text(s, clock, phone, "Rae 30", { app: "friendship" });
    await s.close();
    const sent: SendRequest[] = [];
    let holdQueue = true;
    class HeldAdapter extends BlooioAdapter {
      override async deliver(messages: Outbound[]): Promise<Delivery[]> {
        return holdQueue ? [] : super.deliver(messages);
      }
    }
    const { s: restarted } = service(clock, {
      adapter: (_net, rt) => new HeldAdapter({
        from: "+12125550100", clock, app: rt.app.id, log: () => {},
        provider: { kind: "sim", send: async request => { sent.push(request); return { providerMessageId: request.idempotencyKey, status: "sent" }; } },
      }),
    });
    await restarted.start();
    const runtime = restarted.runtimeFor("friendship")!;
    const queue = (runtime.adapter as BlooioAdapter).queue;
    const person = (await restarted.accounts.personFor(phone))!;
    const input = { personId: person.id, app: "friendship", eventType: "plan", subjectId: "expired-plan", urgency: "requested" as const, summary: "Dinner is confirmed." };
    const enqueue = async (subjectId: string, expiresAt: number) => {
      const { item } = await restarted.notify!.add({ ...input, subjectId, expiresAt }, clock.now());
      await restarted.notifyTick();
      const id = deliveryIdFor(person.id, [item.id]);
      expect(await queue.statusOf(id)).toBe("pending");
      expect(await one(sql`select member_id from platform.outbound where id = ${id}`))
        .toEqual({ member_id: (await memberOf("friendship", phone))!.id });
      return id;
    };
    const expired = await enqueue("expired-plan", clock.now() + MINUTE);
    clock.advance(MINUTE);
    const current = await enqueue("current-plan", clock.now() + HOUR);
    holdQueue = false;
    await queue.inbound(phone);
    await runtime.deliver();
    expect(sent.map(r => r.idempotencyKey)).toEqual([`tn:${current}`]);
    expect(await queue.statusOf(expired)).toBe("expired");
  }, T);

  test("SVC-04 and SVC-05 after a restart, a waiting reply is sent once; a stale proactive row and an old row expire unsent", async () => {
    await fresh();
    const clock = new SimClock(START);
    const { s } = service(clock);
    const p = newPhone();
    await text(s, clock, p, "Wu 33", { app: "friendship" });
    const m = (await memberOf("friendship", p))!;
    const row = (id: string, status: string, ago: number, proactive: boolean) =>
      sql`insert into network.messages (app_id, id, member_id, direction, channel, body, status, proactive, system, ts) values ('friendship', ${id}, ${m.id}, 'outbound', 'imessage', ${`body ${id}`}, ${status}, ${proactive}, false, ${new Date(clock.now() - ago)})`;
    await row("w-reply", "deferred_quiet_hours", HOUR, false);
    await row("w-probe-old", "queued", 30 * HOUR, true);
    await row("w-ancient", "queued", 4 * DAY, false);
    await s.close();
    const sent: SendRequest[] = [];
    const provider = { kind: "blooio" as const, send: async (r: SendRequest) => { sent.push(r); return { providerMessageId: `p${sent.length}`, status: "queued" as const }; } };
    const live = { adapter: (_net: unknown, rt: NetworkRuntime) => new BlooioAdapter({ from: "+12125550100", provider, clock, env: {}, app: rt.app.id, log: () => {} }) };
    const { s: seeder } = service(clock, live);
    await seeder.start();
    const queue = (seeder.runtimeFor("friendship")!.adapter as BlooioAdapter).queue;
    await queue.inbound(p);
    await queue.enqueue(sql, [
      { id: "w-reply", memberId: m.id, to: p, kind: "reply", text: "body w-reply", city: "nyc" },
      { id: "w-probe-old", memberId: m.id, to: p, kind: "proactive", text: "body w-probe-old", city: "nyc" },
      { id: "w-ancient", memberId: m.id, to: p, kind: "reply", text: "body w-ancient", city: "nyc" },
    ]);
    for (const [id, ago] of [["w-reply", HOUR], ["w-probe-old", 30 * HOUR], ["w-ancient", 4 * DAY]] as const)
      await sql`update platform.outbound set created_at = ${new Date(clock.now() - ago)} where id = ${id}`;
    await seeder.close();
    for (let i = 0; i < 2; i++) {
      const { s: again } = service(clock, live);
      await again.start();
      await again.close();
    }
    expect(sent.filter(r => r.text === "body w-reply").length).toBe(1);
    expect(sent[0]!.idempotencyKey).toBe("tn:w-reply");
    expect(sent.filter(r => r.text !== "body w-reply").length).toBe(0);
    const st = Object.fromEntries((await sql`select id, status from network.messages where id like 'w-%'`).map((r: any) => [r.id, r.status]));
    expect(st["w-probe-old"]).toBe("expired");
    expect(st["w-ancient"]).toBe("expired");
    expect(st["w-reply"]).not.toBe("expired");
  }, T);

  test("SVC-06 the service runs under a non-superuser login with the network_service role: state loads, saves and survives a restart", async () => {
    await fresh();
    await admin(`drop role if exists ${ROLE}`).catch(() => {});
    await admin(`create role ${ROLE} login nosuperuser nobypassrls`);
    await admin(`grant network_service to ${ROLE}`);
    await admin(`grant connect on database ${DB} to ${ROLE}`);
    const rlsUrl = `postgres://${ROLE}@localhost:${DEV_PG_PORT}/${DB}`;
    const clock = new SimClock(START);
    const a = service(clock, { url: rlsUrl, auditUrl: URL_, log: l => { if (l.includes("failed")) console.log("LOG", l); } });
    await a.s.start();
    const p = newPhone();
    expect(await text(a.s, clock, p, "Ro 31", { app: "friendship" })).toBe("joined");
    const m = (await memberOf("friendship", p))!;
    // An admin turns matching on (the stored switch), then a tick.
    expect((await a.s.fetch(new Request("http://127.0.0.1/apps/friendship/matching", { method: "POST", headers: { authorization: "Bearer adm-tok", "content-type": "application/json" }, body: JSON.stringify({ on: true }) }))).status).toBe(200);
    expect(await a.s.runtimeFor("friendship")!.tick()).toBe(true);
    await a.s.close();
    // A restart under the same login: the state is read back (before the fix: nothing, and a fresh Network overwrote it).
    const b = service(clock, { url: rlsUrl, auditUrl: URL_ });
    await b.s.start();
    expect(await text(b.s, clock, p, "More time outdoors.", { app: "friendship" })).toBe("handled");
    const state = (await one(sql`select state from network.network_state where id = 'friendship:nyc'`)).state;
    const st = typeof state === "string" ? JSON.parse(state) : state;
    expect(st.matchingEnabled).toBe(true);
    expect(st.members.find((x: any) => x.id === m.id).msgsIn).toBe(2);
    const bodies = (await outbound(m.id)).map(x => x.body);
    expect(new Set(bodies).size).toBe(bodies.length); // no welcome twice
    expect((await (await b.s.fetch(new Request("http://127.0.0.1/health?app=friendship", { headers: { authorization: "Bearer adm-tok" } }))).json()).matchingEnabled).toBe(true);
    // The export reads the member's rows under the role too.
    const rt = b.s.runtimeFor("friendship")!;
    expect((await rt.scoped(tx => tx`select count(*)::int as n from network.messages where member_id = ${m.id}`))[0].n).toBeGreaterThan(0);
  }, T);

  test("SVC-07 and SVC-11: a member's opt-out in the database blocks sends; a STOP from a stranger holds until a fresh opt-in (a join)", async () => {
    await fresh();
    const clock = new SimClock(START);
    const { s, otp } = service(clock);
    const p = newPhone();
    await text(s, clock, p, "Ivy 28", { app: "friendship" });
    const m = (await memberOf("friendship", p))!;
    await sql`update network.members set opted_out = true where id = ${m.id}`;
    await text(s, clock, p, "what's on this weekend?", { app: "friendship" });
    const last = (await outbound(m.id)).filter(x => !x.system).at(-1);
    expect(last.status).toBe("refused_opted_out");
    // A stranger's STOP is honoured: one ledger event; then a web join is a fresh opt-in.
    const q = newPhone();
    expect(await text(s, clock, q, "stop texting me")).toBe("stopped");
    expect(await consentOf(q, "love")).toBe("opted_out");
    const web = site(s, clock, otp);
    await web.login("love", q);
    expect((await web.join("love", 40)).status).toBe(200);
    expect(await consentOf(q, "love")).toBe("opted_in");
    expect((await outbound((await memberOf("love", q))!.id)).map(x => x.status)).toEqual(["dry_run"]);
  }, T);

  // spec/carrierConsent.md: a refusal with no clock bound still stops the line. "ever" does not change that.
  test("a member's ever-intensified refusal with more words after it stops the line like the plain refusal", async () => {
    await fresh();
    const clock = new SimClock(START);
    const { s } = service(clock);
    for (const refusal of [
      "Don't text me again or I'll report you", // the plain refusal already stops on develop
      "Don't ever text me again or I'll report you",
      "don't ever text me again lol",
      "Don't ever text me again. Who is this?",
      "who is this? don't ever text me again",
      "do not ever contact me again. who gave you my number",
      "don't ever text this number again",
    ]) {
      const p = newPhone();
      await text(s, clock, p, "Ivy 28", { app: "friendship" });
      const m = (await memberOf("friendship", p))!;
      const before = (await outbound(m.id)).length;
      expect(await text(s, clock, p, refusal, { app: "friendship" }), refusal).toBe("handled");
      expect([await consentOf(p, "friendship"), (await memberOf("friendship", p))!.opted_out], refusal).toEqual(["opted_out", true]);
      expect((await outbound(m.id)).slice(before).map(x => [x.system, x.body]), refusal).toEqual([[true, APPS.friendship.brand.stop]]);
      const stopped = (await outbound(m.id)).length;
      await text(s, clock, p, "what's on this weekend?", { app: "friendship" });
      expect((await outbound(m.id)).slice(stopped).filter(x => !x.system && x.status === "dry_run"), refusal).toEqual([]);
    }
    // A statement about the sender is not a refusal, with or without "ever".
    const q = newPhone();
    await text(s, clock, q, "Ivy 28", { app: "friendship" });
    await text(s, clock, q, "you never ever text me", { app: "friendship" });
    expect(await consentOf(q, "friendship")).toBe("opted_in");
  }, T);

  test("after STOP, a later text gets one START hint in 30 days (member and stranger); START from a stranger opts back in", async () => {
    // Founder decision 2026-10-11 (#22): a person who sent STOP and texts again is told once how to resume.
    await fresh();
    const clock = new SimClock(START);
    const { s, directs } = service(clock);
    const hint = (to: string) => directs.filter(d => d.to === to && /Reply start to resume/i.test(d.body) && !/won't get more messages/.test(d.body));
    // A member: STOP, then two texts. Exactly one hint; the member's texts still reach the Network.
    const p = newPhone();
    await text(s, clock, p, "Ivy 28", { app: "friendship" });
    expect(await memberOf("friendship", p)).toBeDefined();
    await text(s, clock, p, "STOP", { app: "friendship" });
    expect(await consentOf(p, "friendship")).toBe("opted_out");
    // Cross the fixed-window boundary one minute after the first hint.
    const window = 30 * DAY;
    const boundary = (Math.floor(clock.now() / window) + 1) * window;
    clock.advance(boundary - clock.now() - 1000);
    const firstHintAt = clock.now();
    await text(s, clock, p, "hi", { app: "friendship" });
    await text(s, clock, p, "hello?", { app: "friendship" });
    expect(hint(p).map(d => d.body)).toEqual([APPS.friendship.brand.stoppedHint]);
    // A refused attempt must not extend the interval from the last hint.
    clock.advance(firstHintAt + window - clock.now() - 1);
    await text(s, clock, p, "still waiting", { app: "friendship" });
    expect(hint(p)).toHaveLength(1);
    await text(s, clock, p, "hey", { app: "friendship" });
    expect(hint(p)).toHaveLength(2);
    // A stranger: STOP before joining, then "hi" twice: one hint; START opts them back in.
    const q = newPhone();
    expect(await text(s, clock, q, "stop texting me")).toBe("stopped");
    await text(s, clock, q, "hi");
    await text(s, clock, q, "hi again");
    expect(hint(q)).toHaveLength(1);
    await text(s, clock, q, "START");
    expect(await consentOf(q, "ntwrk")).toBe("opted_in");
  }, T);

  test("the START hint stays at one in 30 days when the retention purge runs between texts", async () => {
    // service.ts stopHint: "at most once in 30 days per number and app". The tick's purge keeps platform rows 2 days.
    await fresh();
    const clock = new SimClock(START);
    const { s, directs } = service(clock);
    const hint = (to: string) => directs.filter(d => d.to === to && /Reply start to resume/i.test(d.body) && !/won't get more messages/.test(d.body));
    const p = newPhone();
    await text(s, clock, p, "Ivy 28", { app: "friendship" });
    await text(s, clock, p, "STOP", { app: "friendship" });
    await text(s, clock, p, "hi", { app: "friendship" });
    expect(hint(p)).toHaveLength(1);
    clock.advance(3 * DAY);
    await s.purge();
    await text(s, clock, p, "hello?", { app: "friendship" });
    expect(hint(p)).toHaveLength(1);
    // After 30 days the next text gets the hint again.
    clock.advance(30 * DAY);
    await s.purge();
    await text(s, clock, p, "hey", { app: "friendship" });
    expect(hint(p)).toHaveLength(2);
  }, T);

  test("SVC-10 a STOP survives a unit that fails once: one ledger event, opted out after the retry, one confirmation", async () => {
    await fresh();
    const clock = new SimClock(START);
    const { s } = service(clock);
    const p = newPhone();
    await text(s, clock, p, "Ola 35", { app: "friendship" });
    const m = (await memberOf("friendship", p))!;
    const net = s.runtimeFor("friendship")!.net;
    const orig = net.onInbound.bind(net);
    let fail = true;
    net.onInbound = async msg => { if (fail) { fail = false; throw new Error("boom"); } return orig(msg); };
    const req = webhook(clock, p, "STOP");
    const first = await s.fetch(req());
    expect(first.status).toBe(200);
    expect((await first.json()).result).toBe("retry_later");
    expect((await sql`select status, attempts from platform.inbound where id = ${`msg:blooio:msg_${evt}`}`)[0]).toMatchObject({ status: "pending", attempts: 1 });
    expect(await count(sql`select count(*)::int as n from platform.consent_events where e164 = ${p} and state = 'opted_out'`)).toBe(1);
    expect(await s.inbox.drain()).toBe(1);
    expect((await sql`select status from platform.inbound where id = ${`msg:blooio:msg_${evt}`}`)[0].status).toBe("done");
    expect((await s.fetch(req())).status).toBe(200);
    expect(await count(sql`select count(*)::int as n from platform.consent_events where e164 = ${p} and state = 'opted_out'`)).toBe(1);
    expect((await memberOf("friendship", p))!.opted_out).toBe(true);
    expect((await outbound(m.id)).filter(x => x.system && x.body === APPS.friendship.brand.stop).length).toBe(1);
  }, T);

  test("SVC-12 an adapter error after commit: the webhook answers 200 and the next tick delivers the row once", async () => {
    await fresh();
    const clock = new SimClock(START);
    let calls = 0, fails = 0;
    const delivered: string[] = [];
    const flaky = (): ChannelAdapter => ({
      name: "blooio", storedStatus: "queued",
      async deliver(msgs: Outbound[]): Promise<Delivery[]> { calls++; if (calls === 2) { fails++; throw new Error("provider down"); } delivered.push(...msgs.map(x => x.id)); return msgs.map(x => ({ id: x.id, status: "accepted" })); },
      async flush() { return []; },
      async direct() { return "accepted"; },
    });
    const { s } = service(clock, { adapter: () => flaky() });
    const p = newPhone();
    expect(await text(s, clock, p, "Pia 27", { app: "friendship" })).toBe("joined");
    expect(await text(s, clock, p, "More friends nearby", { app: "friendship" })).toBe("handled"); // its reply fails to hand over
    expect(fails).toBe(1);
    const m = (await memberOf("friendship", p))!;
    const waiting = (await outbound(m.id)).filter(x => x.status === "queued").map(x => x.id);
    expect(waiting.length).toBe(1);
    await s.tick();
    expect(delivered.filter(id => id === waiting[0]).length).toBe(1);
    expect((await outbound(m.id)).every(x => x.status === "accepted")).toBe(true);
  }, T);

  test("SVC-15 an outbound id stored with other content fails the unit; the same content is idempotent", async () => {
    await fresh();
    const clock = new SimClock(START);
    const { s } = service(clock);
    const p = newPhone();
    await text(s, clock, p, "Qi 26", { app: "friendship" });
    const rt = s.runtimeFor("friendship")!, m = (await memberOf("friendship", p))!;
    await rt.unitOfWork(() => { rt.system(m.id, "fixed-id", "first text"); });
    await rt.unitOfWork(() => { rt.system(m.id, "fixed-id", "first text"); });
    await expect(rt.unitOfWork(() => { rt.system(m.id, "fixed-id", "another text"); })).rejects.toThrow("already stored");
    expect((await sql`select body from network.messages where id = 'fixed-id'`).map((r: any) => r.body)).toEqual(["first text"]);
  }, T);

  test("SVC-19 shared-line routing: a two-app member's reply goes to the app with the open item, not the app that wrote last", async () => {
    await fresh();
    const clock = new SimClock(START);
    const { s } = service(clock);
    const p = newPhone();
    await text(s, clock, p, "Ren 32", { app: "friendship" });
    await text(s, clock, p, "love");
    await text(s, clock, p, "Ren 32");
    const sl = (await memberOf("love", p))!, fr = (await memberOf("friendship", p))!;
    const proposedAt = new Date(clock.now());
    await sql`insert into network.opportunities (app_id,id,kind,state,city,objective,created_at,updated_at)
      values ('love','opp-1','intro','PROPOSED','nyc','Coffee date',${proposedAt},${proposedAt})`;
    await sql`insert into network.messages (app_id, id, member_id, direction, channel, body, status, opportunity_id, proactive, system, ts) values ('love', 'probe-1', ${sl.id}, 'outbound', 'imessage', 'probe', 'dry_run', 'opp-1', true, false, ${new Date(clock.now())})`;
    await sql`insert into network.messages (app_id, id, member_id, direction, channel, body, status, proactive, system, ts) values ('friendship', 'note-1', ${fr.id}, 'outbound', 'imessage', 'note', 'dry_run', false, false, ${new Date(clock.now() + MINUTE)})`;
    clock.advance(2 * MINUTE);
    expect(await text(s, clock, p, "yes! also my friend is on friends.help")).toBe("handled");
    expect((await sql`select app_id from network.messages where direction = 'inbound' and body like 'yes!%'`).map((r: any) => r.app_id)).toEqual(["love"]);
  }, T);

  test("SVC-21 and SVC-24: malformed staff input gets 400 and no audit row; GET /review saves nothing", async () => {
    await fresh();
    const clock = new SimClock(START);
    const { s } = service(clock);
    await s.tick();
    const call = (method: string, path: string, b?: unknown) => s.fetch(new Request(`http://127.0.0.1${path}`, { method, headers: { authorization: "Bearer adm-tok", "content-type": "application/json" }, ...(b !== undefined ? { body: JSON.stringify(b) } : {}) }));
    const before = await count(sql`select count(*)::int as n from network.staff_audit`);
    expect((await call("POST", "/review/%E0%A4%A", { decision: "approve" })).status).toBe(400);
    expect((await call("POST", "/review/o1", { decision: "approve", note: 7, revision: 0 })).status).toBe(400);
    expect((await call("POST", "/review/o1", { decision: "approve", explanations: ["x"], revision: 0 })).status).toBe(400);
    // spec/reviewDeadline.md, "A decision applies only to the revision the reviewer saw": a staff decision carries a revision.
    for (const revision of [undefined, -1, 1.5, "0"]) expect((await call("POST", "/review/o1", { decision: "approve", revision })).status).toBe(400);
    expect((await call("POST", "/safety/lift", { memberId: "m", note: { x: 1 } })).status).toBe(400);
    expect(await count(sql`select count(*)::int as n from network.staff_audit`)).toBe(before);
    const saved = async () => (await one(sql`select saved_at from network.network_state where id = 'ntwrk:nyc'`)).saved_at.getTime();
    const t0 = await saved();
    await sleep(20);
    expect((await call("GET", "/review")).status).toBe(200);
    expect(await saved()).toBe(t0);
  }, T);

  test("PLAT-07 in production the public API needs a Turnstile token: none means 400 and no code sent", async () => {
    await fresh();
    const clock = new SimClock(START);
    const k = "k".repeat(40);
    const otp = new FakeOtp();
    const { s } = service(clock, {
      env: { PLATFORM_ENV: "production", TURNSTILE_SECRET_KEY: "0x4AAA", PLATFORM_HASH_KEY: k, PLATFORM_SESSION_SECRET: "s".repeat(40), PLATFORM_PROXY_SECRET: k },
      tokens: `admin@*:${"t".repeat(40)}`, publicApi: { otp, minStartMs: 0, minVerifyMs: 0 },
    });
    const res = await s.publicFetch(new Request("https://slop.date/api/auth/otp/start", { method: "POST", headers: { host: "slop.date", "content-type": "application/json" }, body: JSON.stringify({ phone: newPhone() }) }));
    expect([res.status, (await res.json()).error]).toEqual([400, "turnstile"]);
    expect(otp.sent).toBe(0);
    // Production refuses a dev site's host name.
    expect((await s.publicFetch(new Request("http://localhost:5102/api/app", { headers: { host: "localhost:5102" } }))).status).toBe(404);
  }, T);
});

describe("PLAT-06 the production boot check", () => {
  test("main.ts exits non-zero and names what is missing; dev providers never start in production", async () => {
    const run = async (env: Record<string, string>) => {
      const p = spawnProcess([process.execPath, "--import", "tsx", "packages/network/service/main.ts", "--once", "--dry-run"], {
        cwd: REPO, env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env }, stdout: "pipe", stderr: "pipe",
      });
      const code = await p.exited;
      return { code, err: await new Response(p.stderr).text() };
    };
    const missing = await run({ PLATFORM_ENV: "production", OTP_PROVIDER: "dev", DATABASE_URL: "postgres://x@db.invalid/none" });
    expect(missing.code).not.toBe(0);
    // The network boot policy requires a real provider. Blooio's app allow-list is optional.
    for (const word of ["refusing to start", "OTP_PROVIDER=twilio or blooio", "TURNSTILE_SECRET_KEY", "PLATFORM_PROXY_SECRET", "PLATFORM_HASH_KEY", "PLATFORM_SESSION_SECRET"]) expect(missing.err).toContain(word);
    const undeclared = await run({ DATABASE_URL: "postgres://x@db.invalid/none" });
    expect(undeclared.code).not.toBe(0);
    expect(undeclared.err).toContain("PLATFORM_ENV");
  }, 60_000);
});
