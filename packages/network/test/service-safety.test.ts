// Reports, holds and bans across apps, staff verification, and private photos through the service
// (archived admin console guide 3.7.1; founder decisions 2026-10-08: photos and ratings are for verified
// adults only). Postgres in a database of its own per test process; dry-run sends; fictional numbers
// (+1 212 555 01xx); photos in a temporary folder (no R2).
import { serveHttp } from "../../core/src/runtime/http.ts";
import { createBackend, loadConfig } from "../../../apps/backend/backend.ts";
import { findExecutable } from "../../core/src/runtime/process.ts";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { publicAppId, HOUR, MINUTE, SimClock } from "@thenetwork/core";
import { TURN_PATH, type TurnRequest, type TurnResponse } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { earliestDayKeyOf } from "../../core/src/birth-date.ts";
import { signBlooioPayload } from "../../blooio/src/blooio/webhook.ts";
import type { SendRequest } from "../../blooio/src/types.ts";
import { cloneTestDb, DEV_PG_PORT, devPgUp } from "../../db/dev-pg.ts";
import { APPS, type AppId } from "../../platform/src/apps.ts";
import type { OtpProvider } from "../../platform/src/otp.ts";
import { LocalDiskPhotoStorage, PHOTO_CONSENT, type PhotoRater } from "../../platform/src/photos.ts";
import { BlooioAdapter, DryRunAdapter } from "../service/channel.ts";
import { ServiceClient } from "../../../apps/observatory/src/sources/service.ts";
import { NetworkService, WEBHOOK_PATH, type ServiceOptions } from "../service/service.ts";
import { PHOTO_TEXT } from "../service/photoIntake.ts";
import { Mini, START } from "./mini.ts";
import { loadSnapshot } from "../service/snapshot.ts";
import { presentInNyc } from "../src/network.ts";
import type { TimeOption } from "../src/classify.ts";
import { WATCH } from "../src/trust.ts";
import { resolveConfig } from "../../engine/src/config.ts";
import { localEmbed } from "../../engine/src/embed.ts";
import { friendshipInfo, friendshipPack } from "../../engine/src/packs/friendship/index.ts";
import { World } from "../../engine/src/world.ts";
import { simulatedReviewJudge } from "../../engine/src/reviewJudge.ts";

const T = 300_000;
const pgAvailable = ["16", "17", "18"].some(v => existsSync(`/opt/homebrew/opt/postgresql@${v}/bin/pg_ctl`)) || !!findExecutable("pg_ctl");
const USER = process.env.USER ?? "postgres";
const DB = `network_service_safety_test_${process.pid}`;
const ADMIN_URL = `postgres://${USER}@localhost:${DEV_PG_PORT}/postgres`;
const URL_ = `postgres://${USER}@localhost:${DEV_PG_PORT}/${DB}`;
async function admin(q: string) { const sql = new SQL({ url: ADMIN_URL, max: 1 }); try { await sql.unsafe("set lock_timeout = '5s'"); await sql.unsafe(q); } finally { await sql.close(); } }

const SECRET = "whsec_shared";
const NETS = [{ id: "ntwrk:nyc" }, { id: "love:nyc" }, { id: "career:nyc" }, { id: "friendship:nyc" }];
let phoneSeq = 0;
const newPhone = () => `+121255501${String(++phoneSeq).padStart(2, "0")}`;
const HOSTS: Record<AppId, string> = { ntwrk: "localhost:5101", love: "localhost:5102", career: "localhost:5103", friendship: "localhost:5104" };
const dirs: string[] = [];

class FakeOtp implements OtpProvider {
  readonly name = "fake";
  readonly codes = new Map<string, string>();
  sent = 0;
  async send(e164: string) { this.sent++; const code = String(100000 + this.sent * 7919); this.codes.set(e164, code); return { code }; }
}

let sql: SQL;
const open: NetworkService[] = [];
function service(clock: SimClock, more: Partial<ServiceOptions> = {}) {
  const directs: { app: string; to: string; body: string }[] = [];
  const otp = new FakeOtp();
  const s = new NetworkService({
    url: URL_, clock, instance: "safety", log: () => {}, env: { PLATFORM_ENV: "dev" }, networks: NETS,
    tokens: "admin:adm-tok,safety:saf-tok,reviewer:rev-tok", webhookSecret: SECRET,
    network: { seed: 1 }, publicApi: { otp, minStartMs: 0, minVerifyMs: 0 }, photoStorage: null,
    adapter: (_net, rt) => { const a = new DryRunAdapter(() => {}); a.direct = async (to, body) => { directs.push({ app: rt.app.id, to, body }); return "dry_run"; }; return a; },
    ...more,
  });
  open.push(s);
  return { s, directs, otp };
}

let evt = 0;
async function text(s: NetworkService, clock: SimClock, from: string, body: string, options: {app?: AppId; attachments?: string[]} = {}) {
  const n = ++evt;
  const raw = JSON.stringify({ id: `evt_${n}`, type: "message.received", api_version: "2026-10-01", created_at: clock.now(), organization_id: "org_test", data: { message_id: `msg_${n}`, sender: from, chat_id: from, text: body, protocol: "imessage", attachments: options.attachments } });
  const path = options.app ? `${WEBHOOK_PATH}/${options.app}` : WEBHOOK_PATH;
  const res = await s.fetch(new Request(`http://127.0.0.1${path}`, { method: "POST", headers: { "content-type": "application/json", "x-blooio-signature": signBlooioPayload(SECRET, raw, Math.floor(clock.now() / 1000)) }, body: raw }));
  expect(res.status).toBe(200);
  clock.advance(MINUTE);
  return (await res.json()).result as string;
}
const staff = (s: NetworkService, token: string, method: string, path: string, b?: unknown, headers: Record<string, string> = {}) =>
  s.fetch(new Request(`http://127.0.0.1:4848${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(b ? { "content-type": "application/json" } : {}), ...headers }, ...(b ? { body: JSON.stringify(b) } : {}) }));
async function verifyFriendshipAdults(s: NetworkService, ...memberIds: string[]) {
  for (const memberId of memberIds) {
    for (const check of ["age", "liveness"]) {
      const res = await staff(s, "saf-tok", "POST", `/apps/friendship/members/${memberId}/verify`, {
        check, result: "pass", note: "adult booking fixture",
      });
      expect(await res.json()).toEqual({ ok: true });
    }
  }
}
const memberOf = async (app: AppId, e164: string) =>
  (await sql`select m.id, m.account_status from network.members m join platform.phone_identities ph on ph.person_id = m.person_id where m.app_id = ${app} and ph.e164 = ${e164}`)[0] as { id: string; account_status: string } | undefined;

/** The public API as a site calls it, with a cookie per app. */
function site(s: NetworkService, clock: SimClock, otp: FakeOtp) {
  const jar = new Map<AppId, string>();
  const call = async (app: AppId, method: string, path: string, body?: BodyInit, headers: Record<string, string> = {}) => {
    const res = await s.publicFetch(new Request(`http://127.0.0.1:8790${path}`, { method, headers: { host: HOSTS[app], ...(jar.get(app) ? { cookie: jar.get(app)! } : {}), ...headers }, ...(body ? { body } : {}) }));
    const c = res.headers.get("set-cookie");
    if (c) jar.set(app, c.split(";")[0]!);
    return res;
  };
  const json = async (app: AppId, method: string, path: string, b?: unknown) => {
    const res = await call(app, method, path, b === undefined ? undefined : JSON.stringify(b), { "content-type": "application/json" });
    return { status: res.status, body: await res.json().catch(() => null) as any };
  };
  const login = async (app: AppId, phone: string) => {
    clock.advance(31_000);
    expect((await json(app, "POST", "/api/auth/otp/start", { phone })).status).toBe(200);
    expect((await json(app, "POST", "/api/auth/otp/verify", { phone, code: otp.codes.get(phone) })).status).toBe(200);
  };
  /** A banned number: the same start answer, no code sent, and no session from any code. */
  const loginRefused = async (app: AppId, phone: string) => {
    clock.advance(31_000);
    const sent = otp.sent;
    expect((await json(app, "POST", "/api/auth/otp/start", { phone })).status).toBe(200);
    expect(otp.sent).toBe(sent);
    expect((await json(app, "POST", "/api/auth/otp/verify", { phone, code: otp.codes.get(phone) })).body).toEqual({ ok: false, error: "invalid_code" });
  };
  const join = (app: AppId, age: number, firstName = "Rae") => json(app, "POST", "/api/join", { firstName, age, consent: { sms: true, wording: APPS[app].consent.text } });
  const forget = (app: AppId) => jar.delete(app);
  return { call, json, login, loginRefused, join, forget };
}

/** A small JPEG with an EXIF block carrying GPS. */
function jpeg() {
  const seg = (m: number, p: Uint8Array) => Uint8Array.from([0xff, m, (p.length + 2) >> 8, (p.length + 2) & 0xff, ...p]);
  const enc = (x: string) => new TextEncoder().encode(x);
  return Uint8Array.from([0xff, 0xd8, ...seg(0xe1, enc("Exif\0\0GPSLatitude 40.71")), ...seg(0xc0, new Uint8Array(15)), ...seg(0xda, new Uint8Array(6)), ...enc("SCAN"), 0xff, 0xd9]);
}

describe.skipIf(!pgAvailable)("reports, holds, bans and photos through the service (Postgres)", () => {
  beforeAll(async () => {
    await devPgUp();
  }, T);
  afterEach(async () => { for (const s of open.splice(0)) await s.close().catch(() => {}); });
  afterAll(async () => {
    for (const s of open) await s.close().catch(() => {});
    await sql?.close();
    await admin(`drop database if exists ${DB} with (force)`).catch(() => {});
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });
  const fresh = async () => {
    await sql?.close();
    await cloneTestDb(DB, { skipUp: true });
    sql = new SQL({ url: URL_, max: 2 });
    phoneSeq = 40;
  };

  // spec/staffSafetyService.md, "Live enrollment and ban projection use the current person"
  test("a membership that joins during a staff ban is restricted in its Network runtime", async () => {
    await fresh();
    const clock = new SimClock(START);
    const { s, otp } = service(clock);
    const web = site(s, clock, otp);
    const phone = newPhone();
    expect(await text(s, clock, phone, "love")).toBe("join_asked");
    expect(await text(s, clock, phone, "Ari, 32")).toBe("joined");
    const primary = (await memberOf("love", phone))!;
    const person = (await s.accounts.personFor(phone))!;
    await web.login("friendship", phone);

    let entered!: () => void, release!: () => void;
    const atPersist = new Promise<void>(resolve => { entered = resolve; });
    const allowPersist = new Promise<void>(resolve => { release = resolve; });
    const persistBan = s.people.ban.bind(s.people);
    let snapshotStatus: string | undefined;
    s.people.ban = async (ban, options) => {
      entered();
      await allowPersist;
      await persistBan(ban, options);
      const rt = s.runtimeFor("friendship")!;
      const member = (await memberOf("friendship", phone))!;
      const snapshot = await rt.scoped(tx => loadSnapshot(tx, clock.now(), { app: "friendship" }));
      snapshotStatus = (snapshot.members.find(candidate => candidate.id === member.id) as { accountStatus?: string } | undefined)?.accountStatus;
    };
    const banning = staff(s, "saf-tok", "POST", "/apps/love/safety/ban", { memberId: primary.id, by: "person", note: "confirmed by staff" });
    try {
      await Promise.race([atPersist, banning.then(() => { throw new Error("Ban ended before persistence"); })]);
      expect((await web.join("friendship", 32, "Ari")).status).toBe(200);
      expect(await memberOf("friendship", phone)).toMatchObject({ account_status: "active" });
      release();
      expect(await (await banning).json()).toEqual({ ok: true });
      const member = (await memberOf("friendship", phone))!;
      expect(await s.people.getMembership(person.id, "friendship")).toMatchObject({ state: "restricted" });
      expect(member.account_status).toBe("restricted");
      expect(snapshotStatus).toBe("restricted");
      const rt = s.runtimeFor("friendship")!;
      expect(await rt.readState(n => n.trust.level(member.id))).toBe("hold");
    } finally {
      release();
      await banning;
    }
  });

  test("a ban prevents an already admitted enrollment from creating an active Network member", async () => {
    await fresh();
    const clock = new SimClock(START);
    const { s, otp } = service(clock);
    const web = site(s, clock, otp);
    const phone = newPhone();
    expect(await text(s, clock, phone, "love")).toBe("join_asked");
    expect(await text(s, clock, phone, "Nila, 32")).toBe("joined");
    const primary = (await memberOf("love", phone))!;
    const person = (await s.accounts.personFor(phone))!;
    await web.login("friendship", phone);

    let entered!: () => void, release!: () => void;
    const atProjection = new Promise<void>(resolve => { entered = resolve; });
    const allowProjection = new Promise<void>(resolve => { release = resolve; });
    const createMember = s.createMember.bind(s);
    s.createMember = async (...args) => { entered(); await allowProjection; return createMember(...args); };
    const joining = web.join("friendship", 32, "Nila");
    try {
      await Promise.race([atProjection, joining.then(() => { throw new Error("Enrollment ended before projection"); })]);
      expect(await s.people.getMembership(person.id, "friendship")).toMatchObject({ state: "active" });
      const banned = await staff(s, "saf-tok", "POST", "/apps/love/safety/ban", { memberId: primary.id, by: "phone", note: "confirmed by staff" });
      expect(await banned.json()).toEqual({ ok: true });
      release();
      expect((await joining).body).toMatchObject({ ok: false, error: "review" });
      expect(await s.people.getMembership(person.id, "friendship")).toMatchObject({ state: "removed" });
      expect(await s.accounts.optedIn("friendship", phone)).toBe(false);
      expect(await memberOf("friendship", phone)).toBeUndefined();
    } finally {
      release();
      await joining;
    }
  });

  // spec/staffSafetyService.md, "An interrupted ban resumes from its saved authority"
  test("staff retry completes a durable ban after a process restart without recording another ban", async () => {
    await fresh();
    const clock = new SimClock(START);
    const { s, otp } = service(clock);
    const phone = newPhone();
    expect(await text(s, clock, phone, "love")).toBe("join_asked");
    expect(await text(s, clock, phone, "Mara, 32")).toBe("joined");
    const primary = (await memberOf("love", phone))!;
    const reporter = newPhone();
    expect(await text(s, clock, reporter, "love")).toBe("join_asked");
    expect(await text(s, clock, reporter, "Ana, 30")).toBe("joined");
    expect(await text(s, clock, reporter, "report Mara, she was rude and kept texting me")).toBe("handled");
    const [report] = await s.runtimeFor("love")!.readState(n => n.safetyReports());
    expect(report).toMatchObject({ subjectId: primary.id, status: "open" });
    const web = site(s, clock, otp);
    await web.login("friendship", phone);
    expect((await web.join("friendship", 32, "Mara")).status).toBe(200);
    const peer = (await memberOf("friendship", phone))!;
    s.people.suppress = async () => { throw new Error("fixture: process ended after saving the ban"); };
    const path = "/apps/love/safety/ban";
    const body = { memberId: primary.id, by: "phone", note: "original confirmed case", reportId: report!.id };
    expect((await staff(s, "saf-tok", "POST", path, body)).status).toBe(503);
    expect(await sql`select reason,report_id,projection_completed_at from platform.bans`).toEqual([{ reason: body.note, report_id: report!.id, projection_completed_at: null }]);
    expect(await memberOf("friendship", phone)).toMatchObject({ account_status: "active" });
    await s.close();

    const { s: restarted } = service(clock);
    const retry = await staff(restarted, "saf-tok", "POST", "/apps/friendship/safety/ban", { ...body, memberId: peer.id, note: "retry after restart", reportId: "friendship.rp999" });
    expect(await retry.json()).toEqual({ ok: true });
    expect(await memberOf("love", phone)).toMatchObject({ account_status: "restricted" });
    expect(await memberOf("friendship", phone)).toMatchObject({ account_status: "restricted" });
    expect(await restarted.runtimeFor("friendship")!.readState(n => n.trust.level(peer.id))).toBe("hold");
    expect(await restarted.runtimeFor("love")!.readState(n => n.safetyReports())).toEqual([expect.objectContaining({ id: report!.id, status: "banned" })]);
    expect(await sql`select app_id, payload->>'reportId' as report_id from network.events
      where type='safety_action' and payload->>'action'='ban' order by app_id`).toEqual([
      { app_id: "friendship", report_id: null }, { app_id: "love", report_id: report!.id },
    ]);
    expect(await sql`select reason,projection_completed_at from platform.bans`).toEqual([{ reason: body.note, projection_completed_at: new Date(clock.now()) }]);
    const duplicate = await staff(restarted, "saf-tok", "POST", path, body);
    expect(await duplicate.json()).toEqual({ ok: false, reason: "already_banned" });
  });

  test("a staff phone ban covers a move committed after staff read the number, including projection retry", async () => {
    await fresh();
    const clock = new SimClock(START);
    const { s } = service(clock);
    const { s: other, otp } = service(clock);
    const web = site(other, clock, otp);
    const previous = newPhone(), current = newPhone();
    expect(await text(s, clock, previous, "love")).toBe("join_asked");
    expect(await text(s, clock, previous, "Ari, 32")).toBe("joined");
    const member = (await memberOf("love", previous))!;
    const previousHash = s.accounts.phoneHash(previous), currentHash = s.accounts.phoneHash(current);
    await web.login("love", previous);
    expect((await web.json("love", "POST", "/api/me/phone/start", { phone: current })).body).toEqual({ ok: true });

    const persistBan = s.people.ban.bind(s.people);
    s.people.ban = async (ban, options) => {
      const move = await web.json("love", "POST", "/api/me/phone/confirm", { code: otp.codes.get(current) });
      expect(move.body).toMatchObject({ ok: true });
      await persistBan(ban, options);
    };
    s.people.suppress = async () => { throw new Error("fixture: process ended after saving the ban"); };
    const path = "/apps/love/safety/ban";
    const body = { memberId: member.id, by: "phone", note: "confirmed by staff" };
    expect((await staff(s, "saf-tok", "POST", path, body)).status).toBe(503);
    expect(await memberOf("love", current)).toMatchObject({ id: member.id });
    expect(await other.people.isBanned(previousHash)).toBe(true);
    expect(await other.people.isBanned(currentHash)).toBe(true);

    expect(await (await staff(other, "saf-tok", "POST", path, { ...body, note: "retried by staff" })).json()).toEqual({ ok: true });
    expect(await memberOf("love", current)).toMatchObject({ id: member.id, account_status: "restricted" });
    expect(await other.people.isSuppressed(previousHash)).toBe(true);
    expect(await other.people.isSuppressed(currentHash)).toBe(true);
    const rows = await sql`select phone_hash, reason, projection_completed_at from platform.bans`;
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map(row => row.phone_hash))).toEqual(new Set([previousHash, currentHash]));
    expect(rows.every(row => row.reason === body.note && row.projection_completed_at !== null)).toBe(true);
  });

  test("a number move refuses a staff ban committed after verification and before the move", async () => {
    await fresh();
    const clock = new SimClock(START);
    const { s } = service(clock);
    const { s: other, otp } = service(clock);
    const web = site(other, clock, otp);
    const current = newPhone(), proposed = newPhone();
    expect(await text(s, clock, current, "love")).toBe("join_asked");
    expect(await text(s, clock, current, "Ari, 32")).toBe("joined");
    const member = (await memberOf("love", current))!;
    await web.login("love", current);
    expect((await web.json("love", "POST", "/api/me/phone/start", { phone: proposed })).body).toEqual({ ok: true });

    const movePhone = other.people.movePhone.bind(other.people);
    other.people.movePhone = async move => {
      const response = await staff(s, "saf-tok", "POST", "/apps/love/safety/ban", {
        memberId: member.id, by: "phone", note: "confirmed by staff",
      });
      expect(await response.json()).toEqual({ ok: true });
      return movePhone(move);
    };
    const confirmation = await web.json("love", "POST", "/api/me/phone/confirm", { code: otp.codes.get(proposed) });
    expect(confirmation.body).toMatchObject({ ok: false, error: "review" });
    expect(await memberOf("love", current)).toMatchObject({ id: member.id, account_status: "restricted" });
    expect(await other.people.findPhone(proposed)).toBeUndefined();
    expect(await other.people.isBanned(other.accounts.phoneHash(proposed))).toBe(false);
  });

  const signedSafetyFixture = async (onTestFinished: (stop: () => Promise<void>) => void, otherNames?: readonly [string, string]) => {
    await fresh();
    const clock = new SimClock(START);
    const secret = "synthetic-safety-clarification-turn-secret";
    const { s, otp } = service(clock, { env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: secret } });
    await s.start();
    const server = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: request => s.fetch(request) });
    onTestFinished(() => server.stop(true));
    const ari = newPhone(), ben = newPhone(), careerContact = newPhone();
    const contacts = [["love", ben, 32, otherNames?.[0]], ["career", careerContact, 31, otherNames?.[1]]] as const;
    for (const [app, contact, age, name] of contacts) {
      expect(await text(s, clock, ari, app)).toBe("join_asked");
      expect(await text(s, clock, ari, app === "love" ? "Ari, 30" : "yes")).toBe("joined");
      if (name) {
        const web = site(s, clock, otp);
        await web.login(app, contact);
        expect((await web.join(app, age, name)).status).toBe(200);
      } else {
        expect(await text(s, clock, contact, app)).toBe("join_asked");
        expect(await text(s, clock, contact, `Ben, ${age}`)).toBe("joined");
      }
    }
    const loveAri = (await memberOf("love", ari))!.id;
    const loveBen = (await memberOf("love", ben))!.id;
    const careerAri = (await memberOf("career", ari))!.id;
    const careerBen = (await memberOf("career", careerContact))!.id;
    const recordMeeting = (app: "love" | "career", pair: string[]) => s.runtimeFor(app)!.unitOfWork(net => {
      const state = net.exportState(), now = clock.now();
      state.opps.push({
        id: `${app}.clarification-meeting.${pair[1]}`, origin: "engine", kind: "intro", category: app === "love" ? "romance" : "professional",
        objective: "coffee", detail: "coffee", stage: "done", participants: pair, alternates: [],
        primed: [], status: pair.map(id => [id, "yes"]), explanations: {}, bookedTold: pair,
        createdAt: now - 24 * HOUR, deadline: now - 3 * HOUR, meetingAt: now - 4 * HOUR,
        score: 0.8, generator: "fixture", components: { fit: 0, mutualBenefit: 0, warmPath: 0, novelty: 0,
          timingFit: 0, activationCost: 0, interruptionCost: 0, load: 0, repetition: 0, socialRisk: 0, confidence: 0 },
        exploration: false, sameDay: false, contacted: pair, reminded: [], feedbackFrom: [], tags: [], replacements: 0,
      });
      net.importState(state);
    });
    await recordMeeting("love", [loveAri, loveBen]);
    await recordMeeting("career", [careerAri, careerBen]);
    const signed = async (messageId: string, text: string, app?: AppId, receivedAt = clock.now(), to: string | null = null) => {
      const input: TurnRequest = { channel: "blooio", transport: "imessage", from: ari, to, messageId,
        text, receivedAt, ...(app ? { app: publicAppId(app) } : {}) };
      const body = JSON.stringify(input);
      const headers = await svcSign(secret, { method: "POST", path: TURN_PATH, id: messageId, body, nowS: Math.floor(clock.now() / 1000) });
      const response = await fetch(new URL(TURN_PATH, server.url), { method: "POST", body, headers });
      expect(response.status).toBe(200);
      return await response.json() as TurnResponse;
    };
    const reports = async (app: "love" | "career") => (await s.runtimeFor(app)!.pg.load())?.reports;
    const pending = async (app: "love" | "career") => (await s.runtimeFor(app)!.pg.load())?.members
      .find(member => member.id === (app === "love" ? loveAri : careerAri))?.pendingSafety;
    const loveReplySlot = async () => (await s.runtimeFor("love")!.pg.load())?.members
      .find(member => member.id === loveAri)?.awaiting;
    const clearLoveReplySlot = () => s.runtimeFor("love")!.unitOfWork(net => { net.member(loveAri).awaiting = undefined; });
    const askLove = async (id: string) => {
      const at = clock.now();
      expect(await signed(id, "Report him, he harassed me.", "love")).toMatchObject({
        outcome: "handled", app: publicAppId("love"), replies: [expect.stringContaining(`Who do you mean: ${otherNames?.[0].split(" ", 1)[0] ?? "Ben"}?`)],
      });
      expect(await pending("love")).toMatchObject({ at, targets: [loveBen] });
      clock.advance(MINUTE);
      return at;
    };
    const probeStatus = (id: string) => s.runtimeFor("love")!.readState(net =>
      net.exportState().opps.find(opp => opp.id === id)?.status.find(([member]) => member === loveAri)?.[1]);
    const competingLoveProbe = async (id: string, counterpart = loveBen, options?: TimeOption[]) => {
      const now = clock.now();
      const deliveryId = `${id}.probe`;
      const body = options ? "Which times work: " + options.map(option => `${option.key}) ${option.label}`).join(", ") + "?" : "Are you open to a date?";
      await s.runtimeFor("love")!.unitOfWork(net => {
        const state = net.exportState();
        const meeting = state.opps.find(opp => opp.id === `love.clarification-meeting.${loveBen}`)!;
        const reporter = state.members.find(member => member.id === loveAri)!;
        state.opps.push({ ...meeting, id, stage: "probing", meetingAt: undefined, bookedTold: undefined,
          participants: [loveAri, counterpart], status: [[loveAri, "probing"], [counterpart, "probing"]], createdAt: now,
          deadline: now + HOUR, contacted: [loveAri, counterpart], ...(options ? { offered: { [loveAri]: options } } : {}) });
        reporter.awaiting = { kind: "probe", oppId: id, at: now, probeReceiptId: deliveryId, probeInboundCount: reporter.msgsIn };
        reporter.lastSent = { body, at: now, consentProbe: id };
        net.importState(state);
      });
      await sql`insert into network.messages (app_id, id, member_id, direction, channel, body, type, status, opportunity_id, proactive, system, ts)
        values ('love', ${deliveryId}, ${loveAri}, 'outbound', 'imessage', ${body}, 'probe',
          'dry_run', ${id}, true, false, ${new Date(now)})`;
      clock.advance(MINUTE);
    };

    return { s, otp, ari, loveAri, loveBen, careerAri, recordMeeting, signed, reports, pending, loveReplySlot, clearLoveReplySlot,
      askLove, probeStatus, competingLoveProbe, clock };
  };

  test("a shared signed safety clarification returns to its exact pending report", async ({ onTestFinished }) => {
    const { s, otp, ari, loveAri, loveBen, careerAri, recordMeeting, signed, reports, pending, clock } = await signedSafetyFixture(onTestFinished);
    const askedAt = clock.now();
    const ask = await signed("pending-safety-ask", "Report him, he harassed me.", "love");
    expect(ask).toMatchObject({ outcome: "handled", app: publicAppId("love"), replies: [expect.stringMatching(/^Who do you mean: Ben\?/)] });
    let probeNo = 0;
    const competingCareerItem = async () => {
      clock.advance(MINUTE);
      await sql`insert into network.opportunities (app_id, id, kind, state, city, objective, created_at, updated_at)
        values ('career', 'career.competing-opportunity', 'intro', 'PROPOSED', 'nyc', 'A meeting',
          ${new Date(clock.now())}, ${new Date(clock.now())}) on conflict (app_id, id) do nothing`;
      await sql`insert into network.messages (app_id, id, member_id, direction, channel, body, status, opportunity_id, proactive, system, ts)
        values ('career', ${"competing-career-probe-" + ++probeNo}, ${careerAri}, 'outbound', 'imessage', 'A Career opportunity is ready.',
          'dry_run', 'career.competing-opportunity', true, false, ${new Date(clock.now())})`;
      expect((await s.memberApps(ari)).find(row => row.app === "career")?.lastItem).toBe(clock.now());
      clock.advance(MINUTE);
    };
    await competingCareerItem();
    const loveBefore = await pending("love");
    expect(await signed("unqualified-cross-app-exclusion", safetyExclusion)).toMatchObject({ app: publicAppId("career") });
    expect(await pending("love")).toEqual(loveBefore);
    expect(await reports("love")).toEqual([]);
    expect(await signed("unrelated-reply", "Thanks")).toMatchObject({ app: publicAppId("career") });
    expect(await signed("forced-career-reply", "Ben", "career")).toMatchObject({ app: publicAppId("career") });
    await competingCareerItem();
    expect(await signed("earlier-signed-reply", "Ben", undefined, askedAt - MINUTE)).toMatchObject({ app: publicAppId("career") });
    expect(await reports("love")).toEqual([]);

    clock.advance(MINUTE);
    expect(await signed("pending-career-report", "Report him, he harassed me.", "career")).toMatchObject({
      outcome: "handled", app: publicAppId("career"), replies: [expect.stringMatching(/^Who do you mean: Ben\?/)],
    });
    await competingCareerItem();
    const careerBefore = await pending("career");
    expect(await signed("ambiguous-app-reply", "Ben")).toMatchObject({ outcome: "handled", replies: [] });
    expect(await pending("love")).toEqual(loveBefore);
    expect(await pending("career")).toEqual(careerBefore);
    expect(await reports("love")).toEqual([]);
    expect(await reports("career")).toEqual([]);
    expect(await signed("drop-career-report", "Never mind", "career")).toMatchObject({ app: publicAppId("career") });

    await competingCareerItem();
    const answer = await signed("pending-safety-answer", "I mean Ben.");
    expect(answer).toMatchObject({ outcome: "handled", app: publicAppId("love"), memberId: loveAri });
    expect(await signed("pending-safety-answer", "I mean Ben.")).toEqual(answer);
    expect(await reports("love")).toMatchObject([
      { reporterId: loveAri, subjectId: loveBen, met: true, kind: "harassment", status: "open" },
    ]);

    const mary = newPhone();
    const web = site(s, clock, otp);
    await web.login("love", mary);
    expect((await web.join("love", 32, "Mary\tJane")).status).toBe(200);
    const loveMary = (await memberOf("love", mary))!.id;
    await recordMeeting("love", [loveAri, loveMary]);
    expect(await signed("pending-multiword-name-ask", "Report her, she harassed me.", "love")).toMatchObject({
      app: publicAppId("love"), replies: [expect.stringMatching(/^Who do you mean: Mary\s+Jane\?/)],
    });
    await competingCareerItem();
    expect(await signed("pending-multiword-name-answer", "Mary Jane")).toMatchObject({ outcome: "handled", app: publicAppId("love") });
    expect(await reports("love")).toHaveLength(2);
    expect(await reports("love")).toEqual(expect.arrayContaining([expect.objectContaining({ subjectId: loveMary })]));
  }, T);

  const safetyExclusion = "No, not Ben. He wasn't there last week.";
  const dedicatedLine = "+12125550999";
  const addDedicatedLine = () => sql`insert into platform.app_lines (line_e164, app_id, city, provider, env)
    values (${dedicatedLine}, 'love', 'nyc', 'blooio', 'dev')`;

  for (const [route, app, to] of [["named app", "love", null], ["dedicated line", undefined, dedicatedLine]] as const) {
    test(`an explicit safety exclusion via the ${route} clears the question and answers the competing probe`, async ({ onTestFinished }) => {
      const { askLove, competingLoveProbe, pending, probeStatus, reports, s, signed, clock } = await signedSafetyFixture(onTestFinished);
      if (to) await addDedicatedLine();
      await askLove("pending-local-safety-ask");
      const probe = "love.competing-safety-probe";
      await competingLoveProbe(probe);
      expect(await probeStatus(probe)).toBe("probing");
      expect(await signed("exclude-local-safety", safetyExclusion, app, clock.now(), to)).toMatchObject({ app: publicAppId("love") });
      expect.soft(await pending("love")).toBeUndefined();
      expect(await probeStatus(probe)).toBe("unavailable");
      expect(await reports("love")).toEqual([]);
      expect(await s.runtimeFor("love")!.readState(net => net.exportState().blocks)).toEqual([]);
      clock.advance(MINUTE);
      expect(await signed("excluded-local-safety-replayed-name", "Ben", app, clock.now(), to)).toMatchObject({ app: publicAppId("love") });
      expect(await reports("love")).toEqual([]);
    }, T);
  }

  // spec/safetyCase.md, "A complete name or confirmation identifies one safety target"
  test("a qualified name answers a signed safety question without taking a competing probe", async ({ onTestFinished }) => {
    const { s, askLove, competingLoveProbe, pending, probeStatus, reports, signed, clock, loveBen } = await signedSafetyFixture(onTestFinished);
    const cy = newPhone();
    expect(await text(s, clock, cy, "love")).toBe("join_asked");
    expect(await text(s, clock, cy, "Cy, 31")).toBe("joined");
    const cyId = (await memberOf("love", cy))!.id;
    await askLove("ask-qualified-local");
    const probe = "love.competing-qualified-safety-probe";
    await competingLoveProbe(probe, cyId);

    expect(await signed("pending-local-pronoun", "him please", "love")).toMatchObject({ app: publicAppId("love") });
    expect(await pending("love")).toMatchObject({ targets: [loveBen] });
    expect(await reports("love")).toEqual([]);
    expect(await probeStatus(probe)).toBe("probing");

    expect(await signed("answer-qualified-local", "Yes, Ben please", "love")).toMatchObject({ app: publicAppId("love") });
    expect(await pending("love")).toBeUndefined();
    expect(await reports("love")).toEqual([expect.objectContaining({ subjectId: loveBen })]);
    expect(await probeStatus(probe)).toBe("probing");
  });

  test("only one matching app can take a qualified shared safety answer", async ({ onTestFinished }) => {
    const { askLove, pending, reports, signed, clock, loveBen, careerAri } = await signedSafetyFixture(onTestFinished);
    await askLove("ask-qualified-shared-love");
    expect(await signed("ask-qualified-shared-career", "Report him, he harassed me.", "career")).toMatchObject({
      outcome: "handled", app: publicAppId("career"), replies: [expect.stringMatching(/^Who do you mean: Ben\?/)],
    });
    clock.advance(MINUTE);
    const competingCareer = async (id: string) => {
      await sql`insert into network.messages (app_id, id, member_id, direction, channel, body, type, status, opportunity_id, proactive, system, ts)
        values ('career', ${id}, ${careerAri}, 'outbound', 'imessage', 'A Career opportunity is ready.', 'probe',
          'dry_run', 'career.competing-qualified-safety-probe', true, false, ${new Date(clock.now())})`;
      clock.advance(MINUTE);
    };

    await competingCareer("qualified-shared-probe-ambiguous");
    expect(await signed("answer-qualified-shared-ambiguous", "Yes, Ben please")).toMatchObject({ outcome: "handled", replies: [] });
    expect(await pending("love")).toMatchObject({ targets: [loveBen] });
    expect(await pending("career")).toBeDefined();
    expect(await reports("love")).toEqual([]);
    expect(await reports("career")).toEqual([]);

    expect(await signed("cancel-qualified-shared-career", "Never mind", "career")).toMatchObject({ app: publicAppId("career") });
    await competingCareer("qualified-shared-probe-unique");
    expect(await signed("answer-shared-pronoun", "him please")).toMatchObject({ app: publicAppId("career") });
    expect(await pending("love")).toMatchObject({ targets: [loveBen] });
    expect(await signed("answer-qualified-shared-unique", "Yes, Ben please")).toMatchObject({ outcome: "handled", app: publicAppId("love") });
    expect(await pending("love")).toBeUndefined();
    expect(await reports("love")).toEqual([expect.objectContaining({ subjectId: loveBen })]);
    expect(await reports("career")).toEqual([]);
  });

  test("an affirmative-looking alternate name still makes a signed shared reply ambiguous", async ({ onTestFinished }) => {
    const { competingLoveProbe, pending, reports, signed, clock } = await signedSafetyFixture(onTestFinished, ["Yeah\tYes", "Yes"]);
    expect(await signed("ask-literal-app", "Report him, he harassed me.", "love")).toMatchObject({
      app: publicAppId("love"), replies: [expect.stringMatching(/^Who do you mean: Yeah\s+Yes\?/)],
    });
    clock.advance(MINUTE);
    expect(await signed("ask-qualified-app", "Report him, he harassed me.", "career")).toMatchObject({
      app: publicAppId("career"), replies: [expect.stringMatching(/^Who do you mean: Yes\?/)],
    });
    clock.advance(MINUTE);
    const loveQuestion = await pending("love");
    const careerQuestion = await pending("career");

    expect(await signed("ambiguous-literal-and-qualified", "Yeah Yes")).toMatchObject({ outcome: "handled", replies: [] });
    expect(await reports("love")).toEqual([]);
    expect(await reports("career")).toEqual([]);
    expect(await pending("love")).toEqual(loveQuestion);
    expect(await pending("career")).toEqual(careerQuestion);

    await competingLoveProbe("love.competing-bare-safety-affirmative");
    expect(await signed("bare-affirmative", "Yes")).toMatchObject({ app: publicAppId("love") });
    expect(await reports("love")).toEqual([]);
    expect(await reports("career")).toEqual([]);
    expect(await pending("love")).toEqual(loveQuestion);
    expect(await pending("career")).toEqual(careerQuestion);
  }, T);

  test("a signed cancellation received before a dedicated app question cannot clear it", async ({ onTestFinished }) => {
    const { askLove, pending, reports, signed, loveBen } = await signedSafetyFixture(onTestFinished);
    await addDedicatedLine();
    const askedAt = await askLove("pending-current-safety");
    expect(await signed("stale-dedicated-cancellation", "Never mind", undefined, askedAt - MINUTE, dedicatedLine))
      .toMatchObject({ app: publicAppId("love") });
    expect(await pending("love")).toMatchObject({ at: askedAt, targets: [loveBen] });
    expect(await reports("love")).toEqual([]);
  }, T);

  // spec/safetyCase.md, "A complete name or confirmation identifies one safety target"
  test("an unmatched explicitly named safety reply cannot confirm a different offered person", async ({ onTestFinished }) => {
    const { askLove, reports, signed } = await signedSafetyFixture(onTestFinished);
    await askLove("unmatched-explicit-safety-name");
    expect(await signed("answer-unmatched-safety-name", "I mean Yes", "love")).toMatchObject({ app: publicAppId("love") });
    expect(await reports("love")).toEqual([]);
  }, T);

  test("an explicit pronoun can still confirm the sole offered safety target", async ({ onTestFinished }) => {
    const { askLove, reports, signed, loveBen, loveReplySlot, clearLoveReplySlot } = await signedSafetyFixture(onTestFinished);
    // The fixture joined the member before restoring a past meeting. Finish the setup prompt.
    await clearLoveReplySlot();
    await askLove("explicit-safety-pronoun");
    expect(await loveReplySlot()).toBeUndefined();
    expect(await signed("answer-explicit-safety-pronoun", "I mean him", "love")).toMatchObject({ app: publicAppId("love") });
    expect(await reports("love")).toEqual([expect.objectContaining({ subjectId: loveBen })]);
  }, T);

  test("an explicit pronoun cannot file a safety report while an interview waits", async ({ onTestFinished }) => {
    const { askLove, pending, reports, signed, loveBen, loveReplySlot } = await signedSafetyFixture(onTestFinished);
    const at = await askLove("safety-pronoun-during-interview");
    expect(await loveReplySlot()).toMatchObject({ kind: "interview" });
    expect(await signed("answer-safety-pronoun-during-interview", "I mean him", "love")).toMatchObject({ app: publicAppId("love") });
    expect(await reports("love")).toEqual([]);
    expect(await pending("love")).toMatchObject({ at, targets: [loveBen] });
  }, T);

  for (const name of ["Mara Sure", "Joey Pass", "Francis No"]) {
    test(`the exact full name ${name} still names the safety target`, async ({ onTestFinished }) => {
      const { askLove, reports, signed, loveBen } = await signedSafetyFixture(onTestFinished, [name, "Ben"]);
      await askLove("full-name-with-control-word");
      expect(await signed("answer-full-name-with-control-word", name, "love")).toMatchObject({ app: publicAppId("love") });
      expect(await reports("love")).toEqual([expect.objectContaining({ subjectId: loveBen })]);
    }, T);
  }

  test("a complete explicit pronoun with courtesy confirms the sole offered safety target", async ({ onTestFinished }) => {
    const { askLove, reports, signed, loveBen, loveReplySlot, clearLoveReplySlot } = await signedSafetyFixture(onTestFinished);
    await clearLoveReplySlot();
    await askLove("courtesy-with-explicit-safety-pronoun");
    expect(await loveReplySlot()).toBeUndefined();
    expect(await signed("answer-courtesy-with-explicit-safety-pronoun", "I mean him please", "love")).toMatchObject({ app: publicAppId("love") });
    expect(await reports("love")).toEqual([expect.objectContaining({ subjectId: loveBen })]);
  }, T);

  test("#626 a signed semicolon qualifier keeps a lone safety question open", async ({ onTestFinished }) => {
    const { askLove, clearLoveReplySlot, pending, reports, signed, loveBen } = await signedSafetyFixture(onTestFinished);
    await clearLoveReplySlot();
    const askedAt = await askLove("626-lone-safety-ask");
    expect(await signed("626-lone-safety-qualifier", "It was someone else; I think.", "love")).toMatchObject({ app: publicAppId("love") });
    expect(await pending("love")).toMatchObject({ at: askedAt, targets: [loveBen] });
    expect(await reports("love")).toEqual([]);
  }, T);

  for (const { choice, picksFriday } of [
    { choice: "Friday works.", picksFriday: true },
    { choice: "I think Friday works.", picksFriday: true },
    { choice: "Friday probably works, that was my first choice.", picksFriday: false },
    { choice: "Maybe it was Friday 7pm that worked.", picksFriday: false },
  ]) {
    test(`#626 a semicolon can separate the offered reply "${choice}" from a safety correction`, async ({ onTestFinished }) => {
      const { s, askLove, clock, competingLoveProbe, pending, reports, signed, loveAri, loveBen } = await signedSafetyFixture(onTestFinished);
      const offer = "love.626-semicolon-time-probe";
      const friday = Date.UTC(2026, 9, 16, 23);
      const saturday = Date.UTC(2026, 9, 17, 15);
      await askLove("626-semicolon-time-safety-ask");
      await competingLoveProbe(offer, loveBen, [
        { key: "a", label: "Friday 7pm", start: friday, end: friday + HOUR },
        { key: "b", label: "Saturday 11am", start: saturday, end: saturday + HOUR },
      ]);
      await signed("626-semicolon-time-reply", `It was someone else; ${choice}`, "love");
      const safetyPending = Boolean(await pending("love"));
      const picked = await s.runtimeFor("love")!.readState(net => net.exportState().opps.find(opp => opp.id === offer)?.picks?.[loveAri]);
      for (const i of [0, 1]) {
        clock.advance(MINUTE);
        await signed(`626-semicolon-time-later-yes-${i}`, "Yes.", "love");
      }
      const reportOnExcludedMember = (await reports("love"))?.some(report => report.subjectId === loveBen);
      expect({ safetyPending, picked, reportOnExcludedMember }).toEqual({
        safetyPending: false, picked: picksFriday ? [friday] : undefined, reportOnExcludedMember: false,
      });
    }, T);
  }

  const replacementReplies = [
    { scenario: "a complete replacement", reply: "It was someone else.", keepsQuestion: false, expectedProbe: "probing" },
    { scenario: "a replacement before an independent question", reply: "It was someone else. Can we still meet Friday?", keepsQuestion: false },
    { scenario: "a replacement with leading no", reply: "No, it was someone else.", keepsQuestion: false, expectedProbe: "probing" },
    { scenario: "an independent yes after a replacement with leading no", reply: "No, it was somebody else. Yes.", keepsQuestion: false, expectedProbe: "available" },
    { scenario: "incidental help with scheduling", reply: "Someone else can pick up my kid, so yes.", keepsQuestion: true },
    { scenario: "a tag question", reply: "It was someone else, right?", keepsQuestion: true },
    { scenario: "a question with grouped punctuation", reply: "It was somebody else!?", keepsQuestion: true },
    { scenario: "a replacement qualified by maybe", reply: "It was someone else, maybe.", keepsQuestion: true },
    { scenario: "a replacement qualified by I think", reply: "It was somebody else, I think.", keepsQuestion: true },
    { scenario: "a replacement qualified after a semicolon", reply: "It was someone else; maybe.", keepsQuestion: true, expectedProbe: "probing" },
    { scenario: "an independent semicolon yes", reply: "It was someone else; yes.", keepsQuestion: false, expectedProbe: "available" },
    { scenario: "an independent semicolon yes after leading no", reply: "No, it was someone else; yes.", keepsQuestion: false, expectedProbe: "available" },
    { scenario: "a semicolon I think qualifier", reply: "It was someone else; I think.", keepsQuestion: true, expectedProbe: "probing" },
    { scenario: "a semicolon maybe attribution", reply: "It was someone else; maybe it was Ben after all.", keepsQuestion: true, expectedProbe: "probing" },
    { scenario: "a semicolon I think attribution", reply: "It was someone else; I think it was Ben after all.", keepsQuestion: true, expectedProbe: "probing" },
    { scenario: "a semicolon qualified by actual uncertainty", reply: "It was someone else; I'm not certain whether it was Ben.", keepsQuestion: true, expectedProbe: "probing" },
    { scenario: "a semicolon qualified after a discourse marker", reply: "It was someone else; actually, maybe it was Ben.", keepsQuestion: true, expectedProbe: "probing" },
    { scenario: "a semicolon with a modal attribution after a discourse marker", reply: "It was someone else; actually, it might have been Ben.", keepsQuestion: true, expectedProbe: "probing" },
    { scenario: "a semicolon with a bare modal attribution", reply: "It was someone else; it might have been Ben.", keepsQuestion: true, expectedProbe: "probing" },
    { scenario: "a bare pronoun rejection", reply: "not him", keepsQuestion: true },
  ];
  for (const { scenario, reply, keepsQuestion, expectedProbe } of replacementReplies) {
    // spec/safetyCase.md, "An unrelated reply keeps a current safety question"
    test(`#626 signed replacement attribution handles ${scenario}`, async ({ onTestFinished }) => {
      const { askLove, clock, competingLoveProbe, pending, probeStatus, reports, signed, loveBen } = await signedSafetyFixture(onTestFinished);
      const askedAt = await askLove("replacement-safety-ask");
      await competingLoveProbe("love.replacement-competing-probe");
      expect(await signed("replacement-safety-answer", reply, "love")).toMatchObject({ app: publicAppId("love") });
      expect(await reports("love")).toEqual([]);
      if (expectedProbe) expect(await probeStatus("love.replacement-competing-probe")).toBe(expectedProbe);
      if (keepsQuestion) {
        expect(await pending("love")).toMatchObject({ at: askedAt, targets: [loveBen] });
      } else {
        expect(await pending("love")).toBeUndefined();
        clock.advance(MINUTE);
        await signed("replacement-first-yes", "yes", "love");
        clock.advance(MINUTE);
        await signed("replacement-later-yes", "yes", "love");
        expect(await reports("love")).toEqual([]);
      }
    }, T);
  }

  const safetyControlCases = [
    { name: "Nvm", reply: "nvm", probeReply: undefined },
    { name: "No", reply: "no", probeReply: undefined },
    { name: "No", reply: "no", probeReply: "unavailable" },
    { name: "Yes", reply: "yes", probeReply: "available" },
    { name: "Nah", reply: "nah", probeReply: "unavailable" },
    { name: "Naw", reply: "naw", probeReply: undefined },
    { name: "Sure", reply: "sure", probeReply: "available" },
    { name: "Okay", reply: "okay", probeReply: "available" },
    { name: "No Thanks", reply: "No thanks", probeReply: "unavailable" },
    { name: "Sure Thing", reply: "Sure thing", probeReply: "available" },
    { name: "Not Now", reply: "Not now", probeReply: "unavailable" },
    { name: "No Can Do", reply: "No can do", probeReply: "unavailable" },
    { name: "Hard Pass", reply: "Hard pass", probeReply: "unavailable" },
    { name: "Rather Not", reply: "Rather not", probeReply: "unavailable" },
    { name: "Not Interested", reply: "Not interested", probeReply: "unavailable" },
    { name: "No", reply: "No thanks", probeReply: "unavailable" },
    { name: "No", reply: "No, thanks", probeReply: undefined },
    { name: "No", reply: "Okay, no", probeReply: "unavailable" },
    { name: "Nah", reply: "Nah please", probeReply: "unavailable" },
    { name: "Yes Thanks", reply: "Yes thanks", probeReply: "available" },
  ];
  for (const { name, reply, probeReply } of safetyControlCases) {
    // spec/safetyCase.md, "An unrelated reply keeps a current safety question"
    test(`a signed ${reply} does not name ${name} with ${probeReply ? "a competing probe" : "only a safety question"}`, async ({ onTestFinished }) => {
      const { askLove, clearLoveReplySlot, competingLoveProbe, pending, probeStatus, reports, signed, loveBen } = await signedSafetyFixture(onTestFinished, [name, "Ben"]);
      const askedAt = await askLove("controls-safety-ask");
      const probe = "love.control-reply-competing-probe";
      if (probeReply) await competingLoveProbe(probe);
      else await clearLoveReplySlot();

      expect(await signed("controls-safety-reply", reply, "love")).toMatchObject({ app: publicAppId("love") });
      expect.soft(await reports("love")).toEqual([]);
      if (probeReply) {
        expect(await probeStatus(probe)).toBe(probeReply);
        expect(await pending("love")).toMatchObject({ at: askedAt, targets: [loveBen] });
        expect(await signed("controls-qualified-name", `I mean ${name}`, "love")).toMatchObject({ app: publicAppId("love") });
        expect(await reports("love")).toEqual([expect.objectContaining({ subjectId: loveBen })]);
      } else {
        expect(await pending("love")).toBeUndefined();
      }
    }, T);
  }

  for (const [reply, name] of [["nvm", "Nvm"], ["I mean No", "No"]] as const) {
    // spec/safetyCase.md, "An unrelated reply keeps a current safety question"
    test(`a signed ${reply} cannot route to the app where it looks like a control name`, async ({ onTestFinished }) => {
      const { askLove, clock, pending, careerAri, reports, signed, loveBen } = await signedSafetyFixture(onTestFinished, [name, "Ben"]);
      const askedAt = await askLove("shared-control-safety-ask");
      await sql`insert into network.messages (app_id, id, member_id, direction, channel, body, status, opportunity_id, proactive, system, ts)
        values ('career', 'shared-control-competing-probe', ${careerAri}, 'outbound', 'imessage', 'A Career opportunity is ready.',
          'dry_run', 'career.shared-control-competing-opportunity', true, false, ${new Date(clock.now())})`;
      clock.advance(MINUTE);

      expect.soft(await signed("shared-control-ordinary-route", reply)).toMatchObject({ app: publicAppId("career") });
      expect(await pending("love")).toMatchObject({ at: askedAt, targets: [loveBen] });
      expect(await reports("love")).toEqual([]);
    }, T);
  }

  // spec/safetyCase.md, "An unrelated reply keeps a current safety question"
  test("an exact name with a non-ASCII letter remains a name", async ({ onTestFinished }) => {
    const { askLove, reports, signed, loveBen } = await signedSafetyFixture(onTestFinished, ["Noé", "Ben"]);
    await askLove("non-ascii-name-safety-ask");
    expect(await signed("non-ascii-name-safety-answer", "Noé", "love")).toMatchObject({ app: publicAppId("love") });
    expect(await reports("love")).toEqual([expect.objectContaining({ subjectId: loveBen })]);
  }, T);

  test("report -> hold on every app -> ban by phone; the banned phone cannot join any app again; every step is audited", async ({ onTestFinished }) => {
    await fresh();
    const clock = new SimClock(START);
    const { s, otp, directs } = service(clock);
    const config = loadConfig({ PLATFORM_ENV: "dev", DATABASE_URL: URL_, PORT: "0", BACKEND_STAFF: "off", MIGRATE_ON_BOOT: "0" });
    const backend = createBackend({ svc: s, config, log: { info() {}, warn() {}, error() {} }, ping: async () => true, now: () => clock.now() });
    const listener = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: backend.staffFetch });
    onTestFinished(async () => { await backend.shutdown([listener]); });
    const staffHttp = (token: string, method: string, path: string, body?: unknown) => fetch(new URL(path, listener.url), {
      method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const web = site(s, clock, otp);
    const ana = newPhone(), ben = newPhone();
    for (const [p, who] of [[ana, "Ana, 30"], [ben, "Ben, 32"]] as const) {
      expect(await text(s, clock, p, "love")).toBe("join_asked");
      expect(await text(s, clock, p, who)).toBe("joined");
    }
    // Ben is on friendship too (the hold and the ban reach every app).
    await web.login("friendship", ben);
    expect((await web.join("friendship", 32, "Ben")).status).toBe(200);
    expect((await web.json("friendship", "GET", "/api/me")).status).toBe(200);
    // A profile-share grant and a pending SHARE flow that exist before the ban.
    const benPerson = (await s.accounts.personFor(ben))!;
    expect(await s.accounts.share(APPS.friendship, { e164: ben, personId: benPerson.id }, "love", ["city"])).toBe(true);
    const benKey = s.accounts.phoneHash(ben);
    await s.people.putPending({ phoneHash: benKey, kind: "share", app: "love", name: null, age: null, at: clock.now() });
    const a = (await memberOf("love", ana))!.id, b = (await memberOf("love", ben))!.id, bf = (await memberOf("friendship", ben))!.id;
    expect(await text(s, clock, ana, "report Ben, he was rude and kept texting me")).toBe("handled");

    // The queue: safety (or admin) only; ids and a kind, never the words.
    expect((await staffHttp("rev-tok", "GET", "/apps/love/safety/reports")).status).toBe(403);
    const q = await (await staffHttp("saf-tok", "GET", "/apps/love/safety/reports")).json() as any;
    expect(q.reports).toHaveLength(1);
    expect(q.reports[0]).toMatchObject({ kind: "harassment", reporterId: a, subjectId: b, status: "open", source: "message", priorReports: 0 });
    expect(JSON.stringify(q)).not.toMatch(/rude|texting/);
    const reportId = q.reports[0].id as string;
    // The report is a product event too (on the reporter's timeline; payload.target names the subject), ids and a kind only.
    const ev = (await sql`select actor_type, type, object_type, object_id, payload from network.events where app_id = 'love' and type = 'report_received'`) as any[];
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ actor_type: "agent", object_type: "member", object_id: a, payload: { reportId, kind: "harassment", memberId: a, target: b, source: "message", met: false } });
    expect(JSON.stringify(ev)).not.toMatch(/rude|texting/);

    // Hold: a decision note of 5+ characters; the person is held on love and on friendship.
    expect((await staffHttp("saf-tok", "POST", "/apps/love/safety/hold", { memberId: b, note: "x" })).status).toBe(400);
    expect(await (await staffHttp("saf-tok", "POST", "/apps/love/safety/hold", { memberId: b, note: "reported after a date", reportId })).json()).toEqual({ reach: "all", ok: true });
    const level = async (app: AppId, id: string) => s.runtimeFor(app)!.readState(n => n.safetyCases().find(c => c.memberId === id)?.level);
    expect(await level("love", b)).toBe("hold");
    expect(await level("friendship", bf)).toBe("hold");

    const loveCase = async () => (await s.runtimeFor("love")!.pg.load())?.cases.find(c => c.memberId === b);
    const heldCase = await loveCase();
    if (!heldCase) throw new Error("Expected a persisted safety case");
    expect(heldCase.status).toBe("held");
    expect(await (await staffHttp("saf-tok", "POST", "/apps/love/safety/close", {
      caseId: heldCase.id, note: "case review recorded",
    })).json()).toEqual({ ok: true });
    expect(await loveCase()).toMatchObject({ id: heldCase.id, status: "closed" });
    expect(await level("love", b)).toBe("hold");
    expect(await (await staffHttp("saf-tok", "POST", "/apps/love/safety/lift", {
      memberId: b, note: "temporary hold reviewed",
    })).json()).toEqual({ ok: true });
    expect(await level("love", b)).not.toBe("hold");

    // Ban by phone.
    expect((await staffHttp("saf-tok", "POST", "/apps/love/safety/ban", { memberId: b, by: "number", note: "confirmed by staff" })).status).toBe(400);
    const foreignReport = await staffHttp("saf-tok", "POST", "/apps/friendship/safety/ban", { memberId: bf, by: "phone", note: "confirmed by staff", reportId });
    expect(foreignReport.status).toBe(409);
    expect(await foreignReport.json()).toEqual({ ok: false, reason: "unknown_report" });
    expect(await sql`select id from platform.bans`).toEqual([]);
    expect(await (await staffHttp("saf-tok", "POST", "/apps/love/safety/ban", { memberId: b, by: "phone", note: "confirmed by staff", reportId })).json()).toEqual({ ok: true });
    expect(await (await staffHttp("saf-tok", "POST", "/apps/love/safety/ban", { memberId: b, by: "phone", note: "confirmed again" })).json()).toEqual({ ok: false, reason: "already_banned" });
    expect((await sql`select scope, report_id, phone_hash is not null as hashed from platform.bans`).map((r: any) => [r.scope, r.report_id, r.hashed])).toEqual([["phone", reportId, true]]);
    // A ban never stores the number itself, only its keyed hash.
    expect(JSON.stringify(await sql`select * from platform.bans`)).not.toContain(ben.slice(2));
    expect((await sql`select app_id, state from platform.memberships m join platform.phone_identities ph on ph.person_id = m.person_id where ph.e164 = ${ben} order by app_id`).map((r: any) => `${r.app_id}:${r.state}`))
      .toEqual(["friendship:restricted", "love:restricted"]);
    expect([(await memberOf("love", ben))!.account_status, (await memberOf("friendship", ben))!.account_status]).toEqual(["restricted", "restricted"]);
    const after = await (await staffHttp("saf-tok", "GET", "/apps/love/safety/reports")).json() as any;
    expect(after.reports[0].status).toBe("banned");
    // The web cookie issued before the ban no longer authenticates.
    // spec/webSession.md, "Only a live token on the requested app can authenticate"
    expect(await web.json("friendship", "GET", "/api/me")).toEqual({ status: 401, body: { ok: false, error: "unauthorized" } });
    // The ban revoked the share grant and deleted the pending SHARE flow; ordinary text is not handled, HELP still answers.
    // spec/safetyCase.md, "A ban allows only carrier commands and app leave"
    expect(await s.people.shareGrants(benPerson.id)).toEqual([
      expect.objectContaining({ fromApp: "love", toApp: "friendship", revokedAt: expect.any(Number) }),
    ]);
    expect(await s.people.getPending(benKey, "share", "love")).toBeUndefined();
    expect(await s.accounts.share(APPS.friendship, { e164: ben, personId: benPerson.id }, "love", ["city"])).toBe(false);
    const replies = directs.length;
    expect(await text(s, clock, ben, "SHARE")).toBe("held");
    expect(await text(s, clock, ben, "are you there?")).toBe("held");
    expect(directs).toHaveLength(replies);
    expect(await text(s, clock, ben, "HELP")).toBe("held");
    expect(directs.slice(replies)).toEqual([expect.objectContaining({ to: ben })]);
    // A banned member can still leave an app: "left" and one compliance reply from that app.
    const beforeLeave = directs.length;
    expect(await text(s, clock, ben, "leave friends.help")).toBe("left");
    expect(directs.slice(beforeLeave)).toEqual([expect.objectContaining({ app: "friendship", to: ben })]);

    // The banned number cannot join any other app, by text or on the web; nothing is stored and nothing is answered.
    const before = directs.length;
    expect(await text(s, clock, ben, "career")).toBe("held");
    expect(directs.length).toBe(before);
    // OTP login: no code is sent to the banned number and no session is issued (PRD 40.3).
    await web.loginRefused("career", ben);
    expect((await web.join("career", 32, "Ben")).body).toMatchObject({ ok: false });
    expect(await memberOf("career", ben)).toBeUndefined();
    // Later attempts stay refused; the banned number never gets a web session to act with.
    clock.advance(MINUTE);
    await web.loginRefused("career", ben);
    expect((await web.join("career", 32, "Ben")).body).toMatchObject({ ok: false });
    expect((await sql`select count(*)::int as n from platform.bans`)[0].n).toBe(1);

    // Audit: requested before result, for the hold and the ban.
    const rows = (await sql`select action, detail->>'safety' as safety, detail->>'phase' as phase, ok from network.staff_audit where action in ('safety', 'read_safety_reports') order by id`) as any[];
    const hold = rows.filter(r => r.safety === "hold").map(r => r.phase), ban = rows.filter(r => r.safety === "ban").map(r => r.phase);
    expect(hold).toEqual(["requested", "result"]);
    for (const action of ["close_case", "lift_hold"]) {
      expect(rows.filter(r => r.safety === action).map(r => [r.phase, r.ok])).toEqual([["requested", true], ["result", true]]);
    }
    expect(ban).toEqual(["refused", "requested", "result", "refused"]);
    expect(rows.filter(r => r.action === "read_safety_reports").length).toBe(2);
  }, T);

  test("ban by person; dismiss a report", async () => {
    await fresh();
    const clock = new SimClock(START);
    const { s, otp } = service(clock);
    const cy = newPhone(), di = newPhone();
    for (const [p, who] of [[cy, "Cy, 40"], [di, "Di, 38"]] as const) { await text(s, clock, p, "love"); await text(s, clock, p, who); }
    const web = site(s, clock, otp), unrelated = site(s, clock, otp);
    await web.login("love", di);
    await unrelated.login("love", cy);
    await text(s, clock, cy, "report Di, she asked me for money on venmo");
    await text(s, clock, di, "report Cy, he was rude");
    const q = (await (await staff(s, "saf-tok", "GET", "/apps/love/safety/reports")).json() as any).reports as any[];
    const aboutCy = q.find(r => r.kind === "harassment")!, aboutDi = q.find(r => r.kind === "scam")!;
    expect((await staff(s, "saf-tok", "POST", "/apps/love/safety/dismiss", { reportId: aboutCy.id, note: "a retaliation report" })).status).toBe(200);
    expect(await (await staff(s, "saf-tok", "POST", "/apps/love/safety/dismiss", { reportId: "nope", note: "no such report" })).json()).toEqual({ ok: false, reason: "unknown_report" });
    expect(await (await staff(s, "saf-tok", "POST", "/apps/love/safety/ban", { memberId: aboutDi.subjectId, by: "person", note: "scam confirmed" })).json()).toEqual({ ok: true });
    expect((await sql`select scope from platform.bans`).map((r: any) => r.scope)).toEqual(["person"]);
    // spec/webSession.md, "Only a live token on the requested app can authenticate"
    expect((await web.json("love", "GET", "/api/me")).status).toBe(401);
    expect((await unrelated.json("love", "GET", "/api/me")).status).toBe(200);
    expect(await text(s, clock, di, "friendship")).toBe("held");
  }, T);

  test("forget: a report or a minor report names neither party in network.events after that party leaves", async () => {
    await fresh();
    const clock = new SimClock(START);
    const { s } = service(clock);
    const names = async (id: string) => ((await sql`select type from network.events where app_id = 'love' and (actor_id = ${id} or object_id = ${id} or position(${id} in payload::text) > 0)`) as any[]).map(r => r.type);
    const [ana, ben, cy, di] = [newPhone(), newPhone(), newPhone(), newPhone()];
    for (const [p, who] of [[ana, "Ana, 30"], [ben, "Ben, 32"], [cy, "Cy, 29"], [di, "Di, 31"]] as const) { await text(s, clock, p, "love"); await text(s, clock, p, who); }
    const b = (await memberOf("love", ben))!.id, c = (await memberOf("love", cy))!.id;
    // The reported member leaves: the report_received row (payload.target) goes with them.
    expect(await text(s, clock, ana, "report Ben, he was rude and kept texting me")).toBe("handled");
    expect(await names(b)).toContain("report_received");
    expect(await text(s, clock, ben, "leave slop.date")).toBe("left");
    expect(await names(b)).toEqual([]);
    // The reporter of a minor report leaves: the minor_reported row (payload.by) goes with them.
    expect(await text(s, clock, cy, "report Di, she's only 15")).toBe("handled");
    expect(await names(c)).toContain("minor_reported");
    expect(await text(s, clock, cy, "leave slop.date")).toBe("left");
    expect(await names(c)).toEqual([]);
  }, T);

  test("minor clear: one staff action clears the signal on every app and dismisses the minor reports; audited; refused while any age says minor", async () => {
    await fresh();
    const clock = new SimClock(START);
    const { s, otp } = service(clock);
    const web = site(s, clock, otp);
    const gil = newPhone(), hal = newPhone();
    for (const [p, who] of [[gil, "Gil, 31"], [hal, "Hal, 34"]] as const) { await text(s, clock, p, "love"); await text(s, clock, p, who); }
    await web.login("friendship", hal);
    expect((await web.join("friendship", 34, "Hal")).status).toBe(200);
    // A wrong report: Hal is 34 by his own record.
    expect(await text(s, clock, gil, "report Hal, he's only 15")).toBe("handled");
    const h = (await memberOf("love", hal))!.id;
    const minorReport = async () => s.runtimeFor("love")!.readState(n => n.safetyReports().find(r => r.kind === "minor" && r.subjectId === h));
    // The minor report is a product event about Hal (out of matching until staff review).
    expect((await sql`select object_id, payload from network.events where app_id = 'love' and type = 'minor_reported'`).map((r: any) => [r.object_id, r.payload.memberId])).toEqual([[h, h]]);
    expect((await minorReport())?.status).toBe("open");
    expect(await s.runtimeFor("love")!.readState(n => n.safetyCases().some(c => c.memberId === h && c.events.some(e => e.kind === "minor_reported")))).toBe(true);

    expect((await staff(s, "rev-tok", "POST", "/apps/love/safety/clear-minor", { memberId: h, note: "record says 34" })).status).toBe(403);
    expect((await staff(s, "saf-tok", "POST", "/apps/love/safety/clear-minor", { memberId: h, note: "x" })).status).toBe(400);
    const res = await staff(s, "saf-tok", "POST", "/apps/love/safety/clear-minor", { memberId: h, note: "record says 34; wrong report" });
    const out = await res.json() as any;
    expect([res.status, out.ok, out.reach]).toEqual([200, true, "all"]);
    expect(Object.fromEntries((out.apps as { app: string; result: string }[]).map(a => [a.app, a.result]))).toEqual({ love: "cleared", friendship: "cleared" });
    expect((await minorReport())?.status).toBe("dismissed");
    // Nothing left to clear.
    expect(await (await staff(s, "saf-tok", "POST", "/apps/love/safety/clear-minor", { memberId: h, note: "again, by mistake" })).json()).toMatchObject({ ok: false, reason: "no_signal" });

    // A member whose own age is 16 stays a minor: the clear is refused.
    const ivy = newPhone();
    await text(s, clock, ivy, "love"); await text(s, clock, ivy, "Ivy, 25");
    expect(await text(s, clock, ivy, "I am 16 years old")).toBe("handled");
    const i = (await memberOf("love", ivy))!.id;
    const refused = await (await staff(s, "saf-tok", "POST", "/apps/love/safety/clear-minor", { memberId: i, note: "trying to clear a minor" })).json() as any;
    expect(refused.ok).toBe(false);
    expect(["stated_minor", "record_minor"]).toContain(refused.reason);

    const rows = (await sql`select detail->>'phase' as phase, ok from network.staff_audit where action = 'safety' and detail->>'safety' = 'clear_minor' order by id`) as any[];
    expect(rows.map(r => `${r.phase}:${r.ok}`)).toEqual(["requested:true", "result:true", "requested:true", "result:false", "requested:true", "result:false"]);
  }, T);

  test("a minor report on love holds the person out of matching on friends until staff clear it", async () => {
    await fresh();
    const clock = new SimClock(START);
    const { s, otp } = service(clock);
    const web = site(s, clock, otp);
    const gil = newPhone(), hal = newPhone();
    for (const [p, who] of [[gil, "Gil, 31"], [hal, "Hal, 34"]] as const) { await text(s, clock, p, "love"); await text(s, clock, p, who); }
    await web.login("friendship", hal);
    expect((await web.join("friendship", 34, "Hal")).status).toBe(200);
    const friendship = s.runtimeFor("friendship")!;
    const hf = (await memberOf("friendship", hal))!.id;
    const onFriendship = () => friendship.readState(n => {
      const m = n.memberList().find(x => x.id === hf);
      return { known: !!m, minor: m?.minor === true, minorSignal: m?.minorSignal === true };
    });
    await friendship.tick();
    expect((await onFriendship()).minorSignal).toBe(false);

    expect(await text(s, clock, gil, "report Hal, he's only 15")).toBe("handled");
    const person = ((await sql`select person_id::text from network.members where app_id = 'friendship' and id = ${hf}`) as { person_id: string }[])[0]!.person_id;
    expect((await sql`select person_id::text from platform.person_minor_signals` as { person_id: string }[]).map(r => r.person_id)).toEqual([person]);
    await friendship.tick();
    expect(await onFriendship()).toEqual({ known: true, minor: true, minorSignal: true });

    const res = await staff(s, "saf-tok", "POST", "/apps/love/safety/clear-minor", { memberId: (await memberOf("love", hal))!.id, note: "record says 34; wrong report" });
    const out = await res.json() as { ok: boolean; apps: { app: string; result: string }[] };
    expect([res.status, out.ok]).toEqual([200, true]);
    expect(Object.fromEntries(out.apps.map(a => [a.app, a.result]))).toEqual({ love: "cleared", friendship: "cleared" });
    expect(await sql`select person_id from platform.person_minor_signals`).toEqual([]);
    await friendship.tick();
    expect(await onFriendship()).toEqual({ known: true, minor: false, minorSignal: false });
  }, T);

  test("one-app minor clears on every app end the person signal, so a later join on a new app is not held", async () => {
    await fresh();
    const clock = new SimClock(START);
    const { s, otp } = service(clock, { tokens: "safety@love:love-safety-tok,safety@friendship:friendship-safety-tok,safety:saf-tok" });
    const web = site(s, clock, otp);
    const gil = newPhone(), hal = newPhone();
    for (const [p, who] of [[gil, "Gil, 31"], [hal, "Hal, 34"]] as const) { await text(s, clock, p, "love"); await text(s, clock, p, who); }
    await web.login("friendship", hal);
    expect((await web.join("friendship", 34, "Hal")).status).toBe(200);
    const hs = (await memberOf("love", hal))!.id, hf = (await memberOf("friendship", hal))!.id;
    expect(await text(s, clock, gil, "report Hal, he's only 15")).toBe("handled");
    const signals = async () => (await sql`select person_id::text from platform.person_minor_signals`).length;
    expect(await signals()).toBe(1);

    const onFriendship = await (await staff(s, "friendship-safety-tok", "POST", "/apps/friendship/safety/clear-minor", { memberId: hf, note: "record says 34" })).json() as { ok: boolean; reach: string; apps: { app: string; result: string }[] };
    expect([onFriendship.ok, onFriendship.reach, onFriendship.apps]).toEqual([true, "app", [{ app: "friendship", result: "cleared" }]]);
    expect(await signals()).toBe(1);

    const onLove = await (await staff(s, "love-safety-tok", "POST", "/apps/love/safety/clear-minor", { memberId: hs, note: "record says 34; wrong report" })).json() as { ok: boolean; reach: string; apps: { app: string; result: string }[] };
    expect([onLove.ok, onLove.reach, onLove.apps]).toEqual([true, "app", [{ app: "love", result: "cleared" }]]);
    expect(await signals()).toBe(0);

    clock.advance(HOUR);
    await web.login("career", hal);
    expect((await web.join("career", 34, "Hal")).status).toBe(200);
    const hp = (await memberOf("career", hal))!.id;
    const career = s.runtimeFor("career")!;
    await career.tick();
    expect(await career.readState(n => n.memberList().find(x => x.id === hp)?.minorSignal === true)).toBe(false);
    expect((await loadSnapshot(sql, clock.now(), { app: "career" })).members.find(x => x.id === hp)).not.toHaveProperty("minorSignalAt");
  }, T);

  test("the console's client (observatory ServiceClient) reads the queue and acts through these routes; the signed-in person is the actor", async () => {
    await fresh();
    const clock = new SimClock(START);
    const { s } = service(clock, { tokens: "admin:adm-tok,safety:saf-tok,admin:console-token-0123456789abcdef0123", consoleToken: "console-token-0123456789abcdef0123" });
    const srv = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: req => s.fetch(req) });
    try {
      const ed = newPhone(), flo = newPhone();
      for (const [p, who] of [[ed, "Ed, 35"], [flo, "Flo, 33"]] as const) { await text(s, clock, p, "love"); await text(s, clock, p, who); }
      await text(s, clock, ed, "report Flo, she threatened me");
      const client = new ServiceClient({ url: `http://127.0.0.1:${srv.port}`, token: "console-token-0123456789abcdef0123", app: "love" });
      const reports = await client.reports();
      expect(Array.isArray(reports) && reports[0]).toMatchObject({ kind: "unsafe", status: "open" });
      const r = (reports as { id: string; subjectId: string }[])[0]!;
      expect(await client.safety("safety.lead@example.org", { action: "hold", memberId: r.subjectId, note: "urgent report", reportId: r.id } as never)).toEqual({ ok: true, reach: "all" });
      expect(await client.safety("safety.lead@example.org", { action: "ban", memberId: r.subjectId, by: "person", note: "threat confirmed", reportId: r.id } as never)).toEqual({ ok: true });
      expect(await client.safety("safety.lead@example.org", { action: "ban", memberId: r.subjectId, by: "person", note: "threat confirmed" } as never)).toMatchObject({ ok: false, code: "already_banned" });
      expect((await sql`select banned_by from platform.bans`).map((x: any) => x.banned_by)).toEqual(["safety.lead@example.org"]);
      expect(new Set((await sql`select actor from network.staff_audit where action = 'safety'`).map((x: any) => x.actor))).toEqual(new Set(["safety.lead@example.org"]));
      // Photos: no photo storage here, so the console hears that photos are off (never a link).
      expect(await client.photos("safety.lead@example.org", r.subjectId, "report review")).toMatchObject({ ok: false });
    } finally { await srv.stop(true); }
  }, T);

  test("text photos on a dedicated Friendship line never enter Love photo intake", async () => {
    await fresh();
    const dir = mkdtempSync(join(tmpdir(), "dedicated-photo-line-")); dirs.push(dir);
    const clock = new SimClock(START);
    const fetched: string[] = [];
    const { s, directs } = service(clock, {
      env: { PLATFORM_ENV: "dev", CLEF_RATINGS: "off" }, photoStorage: new LocalDiskPhotoStorage(dir),
      webhookSecrets: { love: SECRET, friendship: SECRET },
      fetchMedia: async url => { fetched.push(url); return jpeg(); },
    });
    const ana = newPhone();
    const attachments = ["https://media.blooio.com/fixture.jpg"];
    expect(await text(s, clock, ana, "love", {app: "love"})).toBe("join_asked");
    expect(await text(s, clock, ana, "Ana, 31", {app: "love"})).toBe("joined");
    directs.length = 0;

    await text(s, clock, ana, "", {app: "friendship", attachments});
    expect(directs.map(reply => reply.body)).not.toContain(PHOTO_TEXT.ask);
    expect(await sql`select 1 from platform.pending_texts where kind = 'photo_consent'`).toHaveLength(0);
    expect(fetched).toEqual([]);

    expect(await text(s, clock, ana, "", {app: "love", attachments})).toBe("handled");
    expect(directs.map(reply => reply.body)).toContain(PHOTO_TEXT.ask);
    expect(await text(s, clock, ana, "YES PHOTOS", {app: "love"})).toBe("handled");
    await text(s, clock, ana, "", {app: "friendship", attachments});
    expect(fetched).toEqual([]);
    expect(readdirSync(dir)).toHaveLength(0);

    expect(await text(s, clock, ana, "", {app: "love", attachments})).toBe("handled");
    expect(await text(s, clock, ana, "", {attachments})).toBe("handled");
    expect(fetched).toEqual([...attachments, ...attachments]);
    expect(readdirSync(dir)).toHaveLength(2);
  }, T);

  test("photos: adults by stated age (no ID check), a failed staff check refuses, the staff read audited before the link, signed links through the backend, deleted on leave", async () => {
    await fresh();
    const dir = mkdtempSync(join(tmpdir(), "svc-photos-")); dirs.push(dir);
    const clock = new SimClock(START);
    const { s, otp } = service(clock, { env: { PLATFORM_ENV: "dev", NETWORK_ALLOW_MINORS: "1" }, photoStorage: new LocalDiskPhotoStorage(dir), photoBaseUrl: "https://slop.date" });
    const web = site(s, clock, otp);
    const ana = newPhone(), kid = newPhone();
    await web.login("love", ana);
    expect((await web.join("love", 30, "Ana")).status).toBe(200);
    const a = (await memberOf("love", ana))!.id;
    const upload = () => web.call("love", "POST", "/api/photos", jpeg() as unknown as BodyInit, { "content-type": "image/jpeg", "x-photo-consent": PHOTO_CONSENT.version });
    // Founder decision 9: no ID check, a stated adult age is enough.
    expect((await upload()).status).toBe(200);
    expect(readdirSync(dir)).toHaveLength(1);
    // A failed age check recorded by staff (safety only) deletes the photos and refuses further photos.
    expect((await staff(s, "rev-tok", "POST", `/apps/love/members/${a}/verify`, { check: "age", result: "fail", note: "staff review" })).status).toBe(403);
    expect(await (await staff(s, "saf-tok", "POST", `/apps/love/members/${a}/verify`, { check: "age", result: "fail", note: "staff review" })).json()).toEqual({ ok: true });
    expect(readdirSync(dir)).toHaveLength(0);
    expect(await (await upload()).json()).toEqual({ ok: false, error: "not_verified" });
    expect(readdirSync(dir)).toHaveLength(0);
    expect((await sql`select count(*)::int as n from platform.photos`)[0].n).toBe(0);
    expect(await (await staff(s, "saf-tok", "POST", `/apps/love/members/${a}/verify`, { check: "age", result: "pass", note: "staff review" })).json()).toEqual({ ok: true });
    expect((await upload()).status).toBe(200);
    // A 16-year-old member (13+ may join love): verified or not, never photos.
    web.forget("love");
    await web.login("love", kid);
    expect((await web.join("love", 16, "Kai")).status).toBe(200);
    const k = (await memberOf("love", kid))!.id;
    // love's network runs lovePack; love prefs only for the adult (13+ may join, minors never opt in to romance).
    expect(s.runtimeFor("love")!.wiring.pack?.id).toBe("love");
    const prefs = Object.fromEntries((await sql`select id, prefs from network.members where app_id = 'love'`).map((x: any) => [x.id, x.prefs]));
    expect([prefs[a].romanceOptIn, prefs[a].categoriesOptIn]).toEqual([true, ["romance"]]);
    expect([prefs[k].romanceOptIn, prefs[k].categoriesOptIn]).toEqual([false, []]);
    await staff(s, "saf-tok", "POST", `/apps/love/members/${k}/verify`, { check: "age", result: "pass", note: "ID checked by staff" });
    expect(await (await upload()).json()).toEqual({ ok: false, error: "adults_only" });
    // The photo consent says safety looks only after a report: with no open report or safety case about the member, no link (refused and audited).
    expect(await (await staff(s, "saf-tok", "GET", `/apps/love/members/${a}/photos`, undefined, { "x-network-reason": "just curious" })).json()).toEqual({ ok: false, reason: "no_report" });
    // A staff hold opens a safety case about each of them.
    for (const id of [k, a]) expect(await (await staff(s, "saf-tok", "POST", "/apps/love/safety/hold", { memberId: id, note: "report review" })).json()).toEqual({ reach: "all", ok: true });
    expect(await (await staff(s, "saf-tok", "GET", `/apps/love/members/${k}/photos`, undefined, { "x-network-reason": "report review" })).json()).toEqual({ ok: false, reason: "adults_only" });

    // Staff read: a reason is required; the audit row comes before the link.
    expect((await staff(s, "saf-tok", "GET", `/apps/love/members/${a}/photos`)).status).toBe(400);
    expect((await staff(s, "rev-tok", "GET", `/apps/love/members/${a}/photos`, undefined, { "x-network-reason": "report review" })).status).toBe(403);
    const r = await (await staff(s, "saf-tok", "GET", `/apps/love/members/${a}/photos`, undefined, { "x-network-reason": "report review" })).json() as any;
    expect(r.photos).toHaveLength(1);
    expect(r.photos[0].url).toMatch(/^https:\/\/slop\.date\/api\/photos\/view\//);
    const audit = (await sql`select target_id, detail->>'phase' as phase, ok from network.staff_audit where action = 'read_photos' order by id`) as any[];
    expect(audit.map(x => [x.target_id, x.phase, x.ok])).toEqual([[a, "refused", false], [k, "requested", true], [k, "result", false], [a, "requested", true], [a, "result", true]]);
    expect((await sql`select detail->>'caseId' as c from network.staff_audit where action = 'read_photos' and target_id = ${a} and detail->>'phase' = 'requested'`)[0].c).toBeTruthy();
    // The link works through the backend (the site router forwards /api/*), without GPS.
    const u = new URL(r.photos[0].url);
    const img = await web.call("love", "GET", `${u.pathname}${u.search}`);
    expect(img.headers.get("content-type")).toBe("image/jpeg");
    expect(Buffer.from(await img.arrayBuffer()).includes(Buffer.from("GPS"))).toBe(false);

    // Leaving love deletes the photos (bytes and rows).
    web.forget("love");
    await web.login("love", ana);
    expect((await web.json("love", "POST", "/api/me/delete", { scope: "app" })).status).toBe(200);
    expect(readdirSync(dir)).toHaveLength(0);
    expect((await sql`select count(*)::int as n from platform.photos`)[0].n).toBe(0);
  }, T);
  test("DELETE PHOTOS by text erases the photos and the rating; a crash after a lower age or a failed age check is finished by the retention tick", async () => {
    await fresh();
    const dir = mkdtempSync(join(tmpdir(), "svc-photo-sweep-")); dirs.push(dir);
    const clock = new SimClock(START);
    const rater: PhotoRater = { id: "fake", rate: async () => ({ face: 0.5, body: 0.5, overall: 0.5, confidence: 0.9, model: "fake" }) };
    const { s, otp, directs } = service(clock, { photoStorage: new LocalDiskPhotoStorage(dir), photoRater: rater });
    const web = site(s, clock, otp);
    const upload = async () => (await (await web.call("love", "POST", "/api/photos", jpeg() as unknown as BodyInit, { "content-type": "image/jpeg", "x-photo-consent": PHOTO_CONSENT.version })).json()) as { ok: boolean };
    const photosOf = async (member: string) => (await sql`select count(*)::int as n from platform.photos ph join network.members m on m.person_id = ph.person_id and m.app_id = 'love' where m.id = ${member}`)[0].n as number;
    const ratingsOf = async (member: string) => (await sql`select count(*)::int as n from network.facets where member_id = ${member} and id = ${`${member}:appearance`}`)[0].n as number;
    const joined = async (name: string) => {
      web.forget("love");
      const phone = newPhone();
      await web.login("love", phone);
      expect((await web.join("love", 30, name)).status).toBe(200);
      const id = (await memberOf("love", phone))!.id;
      expect((await upload()).ok).toBe(true);
      expect([await photosOf(id), await ratingsOf(id)]).toEqual([1, 1]);
      return { phone, id };
    };
    const ana = await joined("Ana");
    for (const body of ["DELETE PHOTOS", "Please delete my photos, thanks", "pls delete my pictures", "erase my photos please", "remove all photos, thank you", "delete my pics pls", "delete all my pics thx"]) {
      if (body !== "DELETE PHOTOS") expect((await upload()).ok).toBe(true);
      expect(await text(s, clock, ana.phone, body)).toBe("photo_delete");
      expect([body, directs.filter(d => d.to === ana.phone).at(-1)?.body]).toEqual([body, "I deleted your photo and the private rating made from it."]);
      expect([await photosOf(ana.id), await ratingsOf(ana.id)]).toEqual([0, 0]);
    }
    expect(await text(s, clock, ana.phone, "delete my photos")).toBe("photo_delete");
    expect(directs.filter(d => d.to === ana.phone).at(-1)?.body).toBe("You have no photos with me.");
    expect(PHOTO_CONSENT.text).toContain("DELETE PHOTOS");
    const di = await joined("Di");
    await web.login("friendship", di.phone);
    expect((await web.join("friendship", 30, "Di")).status).toBe(200);
    await text(s, clock, di.phone, "friendship");
    const routed = async (body: string) => ((await (s as any).route({ kind: "message", from: di.phone, text: body })) as { app: string }).app;
    expect(await routed("DELETE PHOTOS")).toBe("friendship");
    expect(await text(s, clock, di.phone, "DELETE PHOTOS")).toBe("photo_delete");
    expect(directs.filter(d => d.to === di.phone).at(-1)?.body).toBe("I deleted your photo and the private rating made from it.");
    expect([await photosOf(di.id), await ratingsOf(di.id)]).toEqual([0, 0]);
    const bo = await joined("Bo");
    const sixteen = earliestDayKeyOf(clock.now()) - 160000;
    await sql`update platform.people p set lowest_age = 16, birth_lower = ${sixteen - 10000}, birth_upper = ${sixteen}, birth_youngest = ${sixteen}
      from network.members m where m.id = ${bo.id} and m.person_id = p.id`;
    const cy = await joined("Cy");
    await sql`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from)
      values ('love', ${`${cy.id}:verify:age`}, ${cy.id}, 'fact', 'age check failed', ${sql.array(["verify:age:fail"], "TEXT")}, 'agent_private', 'vouched', 'staff', 0.95, 'confirmed', ${new Date(clock.now())})`;
    expect([await photosOf(bo.id), await ratingsOf(bo.id), await photosOf(cy.id), await ratingsOf(cy.id)]).toEqual([1, 1, 1, 1]);
    await s.purge();
    expect([await photosOf(bo.id), await ratingsOf(bo.id), await photosOf(cy.id), await ratingsOf(cy.id)]).toEqual([0, 0, 0, 0]);
    expect(readdirSync(dir)).toHaveLength(0);
  }, T);

  test("an upload that lands between the photo erasure of a leave and the end of the membership is erased by the next retention tick", async () => {
    await fresh();
    const dir = mkdtempSync(join(tmpdir(), "svc-photo-leave-")); dirs.push(dir);
    const clock = new SimClock(START);
    const rater: PhotoRater = { id: "fake", rate: async () => ({ face: 0.5, body: 0.5, overall: 0.5, confidence: 0.9, model: "fake" }) };
    const { s, otp } = service(clock, { photoStorage: new LocalDiskPhotoStorage(dir), photoRater: rater });
    const web = site(s, clock, otp);
    const phone = newPhone();
    await web.login("love", phone);
    expect((await web.join("love", 30, "Eve")).status).toBe(200);
    const member = (await memberOf("love", phone))!.id;
    const person = (await s.accounts.personFor(phone))!.id;
    const photoRows = async () => (await sql`select count(*)::int as n from platform.photos where person_id = ${person}::uuid`)[0].n as number;
    const ratingRows = async () => (await sql`select count(*)::int as n from network.facets where app_id = 'love' and (id = ${`${member}:appearance`} or source = 'photo_rater')`)[0].n as number;
    const svc = s as unknown as { forget: (...a: unknown[]) => Promise<unknown> };
    const forget = svc.forget.bind(s);
    let late: { ok: boolean } | undefined;
    svc.forget = async (...a: unknown[]) => {
      late = await s.photos.upload(person, "love", jpeg(), PHOTO_CONSENT.version);
      return forget(...a);
    };
    expect((await web.json("love", "POST", "/api/me/delete", { scope: "app" })).status).toBe(200);
    svc.forget = forget;
    expect(late?.ok).toBe(true);
    expect((await s.people.getMembership(person, "love"))?.state).not.toBe("active");
    expect(await photoRows()).toBe(1);
    await s.purge();
    expect([await photoRows(), await ratingRows()]).toEqual([0, 0]);
    expect(readdirSync(dir)).toHaveLength(0);
  }, T);

  // spec/photoRating.md, "Write only after the returned score passes a fresh authority check"
  test("the private member rating follows the latest photos and clears on failed age or a minor age in any app", async () => {
    await fresh();
    const dir = mkdtempSync(join(tmpdir(), "svc-ratings-")); dirs.push(dir);
    const clock = new SimClock(START);
    const ratedPhotoCounts: number[] = [];
    let markFirstRatingStarted!: () => void;
    let finishFirstRating!: () => void;
    const firstRatingStarted = new Promise<void>(resolve => { markFirstRatingStarted = resolve; });
    const waitForFirstRating = new Promise<void>(resolve => { finishFirstRating = resolve; });
    const rater: PhotoRater = { id: "fake", rate: async (_subject, photos) => {
      ratedPhotoCounts.push(photos.length);
      if (ratedPhotoCounts.length === 1) {
        markFirstRatingStarted();
        await waitForFirstRating;
      }
      return { face: 0.5, body: 0.5, overall: photos.length > 1 ? 0.7 : 0.5, confidence: 0.9, model: "fake" };
    } };
    const { s, otp } = service(clock, { photoStorage: new LocalDiskPhotoStorage(dir), photoRater: rater });
    const web = site(s, clock, otp);
    const ana = newPhone();
    await web.login("love", ana);
    expect((await web.join("love", 30, "Ana")).status).toBe(200);
    const a = (await memberOf("love", ana))!.id;
    const upload = async () => (await (await web.call("love", "POST", "/api/photos", jpeg() as unknown as BodyInit, { "content-type": "image/jpeg", "x-photo-consent": PHOTO_CONSENT.version })).json()) as { ok: boolean; id: string };
    const ratings = async () => (await sql`select count(*)::int as n from network.facets where member_id = ${a} and id = ${`${a}:appearance`}`)[0].n as number;
    const pending = upload();
    let second: Awaited<ReturnType<typeof upload>>;
    const ratingVersion = () => sql`select xmin::text as write_version, tags from network.facets where id=${`${a}:appearance`}`;
    let completedVersion: Awaited<ReturnType<typeof ratingVersion>>;
    try {
      await firstRatingStarted;
      clock.advance(MINUTE);
      second = await upload();
      completedVersion = await ratingVersion();
      expect(completedVersion).toHaveLength(1);
    } finally {
      finishFirstRating();
    }
    const first = await pending;
    expect(await ratingVersion()).toEqual(completedVersion);
    expect(ratedPhotoCounts).toEqual([1, 2]);
    expect([first.ok, second.ok]).toEqual([true, true]);
    expect(await ratings()).toBe(1);
    // Deleting one photo recomputes the one private member rating from the remaining photo.
    expect((await web.json("love", "POST", "/api/photos/delete", { id: first.id })).status).toBe(200);
    expect(await ratings()).toBe(1);
    expect(ratedPhotoCounts).toEqual([1, 2, 1]);
    expect((await sql`select privacy_scope from network.facets where id = ${`${a}:appearance`}`)[0].privacy_scope).toBe("agent_private");
    // A failed age check recorded by staff: no rating stays on this app.
    expect((await staff(s, "saf-tok", "POST", `/apps/love/members/${a}/verify`, { check: "age", result: "fail", note: "staff review" })).status).toBe(200);
    expect(await ratings()).toBe(0);
    expect((await staff(s, "saf-tok", "POST", `/apps/love/members/${a}/verify`, { check: "age", result: "pass", note: "staff review" })).status).toBe(200);
    expect((await upload()).ok).toBe(true);
    expect(await ratings()).toBe(1);
    // The same person says they are 15 on another app: rejected under 18+ launch policy, and every photo and every rating goes, on every app.
    await web.login("friendship", ana);
    expect(await web.join("friendship", 15, "Ana")).toMatchObject({ status: 400, body: { ok: false, error: "under_age" } });
    expect(await ratings()).toBe(0);
    expect(readdirSync(dir)).toHaveLength(0);
    const calls = ratedPhotoCounts.length;
    expect((await upload()).ok).toBe(false);
    expect(ratedPhotoCounts).toHaveLength(calls);
  }, T);
  test("friendship: a member staff verified (liveness and age passed, the tags the verify route writes) is verified for the friendship pack; a failed or missing check is not", async () => {
    await fresh();
    const clock = new SimClock(START);
    const { s, otp } = service(clock);
    const web = site(s, clock, otp);
    const ids: string[] = [];
    for (const [i, name] of ["Ari", "Bo"].entries()) {
      web.forget("friendship");
      const phone = newPhone();
      await web.login("friendship", phone);
      expect((await web.join("friendship", 30 + i, name)).status).toBe(200);
      ids.push((await memberOf("friendship", phone))!.id);
    }
    const [ari, bo] = ids as [string, string];
    const verified = async () => {
      const w = new World(await loadSnapshot(sql, clock.now(), { app: "friendship", city: "nyc" }), resolveConfig({ seed: 1 }), localEmbed, friendshipPack);
      return Object.fromEntries(ids.map(id => [id, friendshipInfo(w).get(id)?.verified ?? null]));
    };
    expect(await verified()).toEqual({ [ari]: false, [bo]: false });
    for (const [id, check, result] of [[ari, "liveness", "pass"], [ari, "age", "pass"], [bo, "liveness", "pass"], [bo, "age", "fail"]] as const) {
      expect(await (await staff(s, "saf-tok", "POST", `/apps/friendship/members/${id}/verify`, { check, result, note: "staff review" })).json()).toEqual({ ok: true });
    }
    expect(await verified()).toEqual({ [ari]: true, [bo]: false });
  }, T);

  test.each([
    { name: "age check missing", age: undefined, liveness: "pass", teen: false, delivered: false },
    { name: "liveness check missing", age: "pass", liveness: undefined, teen: false, delivered: false },
    { name: "age check failed", age: "fail", liveness: "pass", teen: false, delivered: false },
    { name: "liveness check failed", age: "pass", liveness: "fail", teen: false, delivered: false },
    { name: "both staff checks passed", age: "pass", liveness: "pass", teen: false, delivered: true },
    { name: "eligible teen and 18-year-old", age: "pass", liveness: undefined, teen: true, delivered: true },
    { name: "teen has no age pass", age: undefined, liveness: undefined, teen: true, delivered: false },
    { name: "teen age pass expired in queue", age: "pass", liveness: undefined, teen: true, delivered: false, expires: "queue" },
    { name: "teen age pass expires during the delivery lock wait", age: "pass", liveness: undefined, teen: true, delivered: false, expires: "claim" },
    { name: "failed age check on teen", age: "fail", liveness: undefined, teen: true, delivered: false },
    { name: "failed age check on 18-year-old", age: "fail", liveness: undefined, teen: true, delivered: false, checkRecipient: true },
    { name: "ntwrk booking after Friendship age failure", age: "fail", liveness: undefined, teen: true, delivered: false, crossApp: true },
  ] as const)("Friendship booking delivery checks the current roster: $name", async fixture => {
    const app = "crossApp" in fixture ? "ntwrk" : "friendship";
    await fresh();
    const clock = new SimClock(START);
    const delivered: SendRequest[] = [];
    const { s, otp } = service(clock, {
      ...(fixture.teen ? { env: { PLATFORM_ENV: "dev", NETWORK_ALLOW_MINORS: "1" } } : {}),
      adapter: (_net, runtime) => runtime.app.id !== app ? new DryRunAdapter(() => {}) : new BlooioAdapter({
        app, city: "nyc", from: "+12125550199", clock, log: () => {},
        provider: { kind: "sim", send: async request => {
          delivered.push(request);
          return { providerMessageId: `friendship-fixture:${request.idempotencyKey}`, status: "sent" };
        } },
      }),
    });
    const web = site(s, clock, otp);
    const recipientPhone = newPhone(), peerPhone = newPhone();
    const recipientAge = fixture.teen ? { birthdate: "2008-06-01" } : { age: 30 };
    const peerBirthdate = fixture.teen ? "2009-06-01" : "2008-06-01";
    for (const [phone, firstName, ageFields] of [
      [recipientPhone, "Ari", recipientAge], [peerPhone, "Blair", { birthdate: peerBirthdate }],
    ] as const) {
      if (app === "ntwrk") expect(await s.accounts.invite(APPS.ntwrk, phone)).toBeDefined();
      await web.login(app, phone);
      expect((await web.json(app, "POST", "/api/join", {
        firstName, ...ageFields, consent: { sms: true, wording: APPS[app].consent.text },
      })).status).toBe(200);
    }
    const recipient = (await memberOf(app, recipientPhone))!.id;
    const peer = (await memberOf(app, peerPhone))!.id;
    const roster = [recipient, peer];
    const snapshot = await loadSnapshot(sql, clock.now(), { app, city: "nyc" });
    expect(snapshot.members.find(member => member.id === peer)).toMatchObject({
      age: fixture.teen ? 17 : 18, birthExact: true, ageConflict: false,
    });
    if (fixture.teen) {
      expect(snapshot.members.find(member => member.id === recipient)).toMatchObject({ age: 18, birthExact: true, ageConflict: false });
    }
    const verify = async (memberId: string, check: "age" | "liveness", result: "pass" | "fail", scope: AppId = app) => {
      expect(await (await staff(s, "saf-tok", "POST", `/apps/${scope}/members/${memberId}/verify`, {
        check, result, note: "staff verification fixture",
      })).json()).toEqual({ ok: true });
    };
    await verify(recipient, "age", "pass");
    if (fixture.age) await verify(peer, "age", "pass");
    if (!fixture.teen) {
      await verify(recipient, "liveness", "pass");
      if (fixture.liveness) await verify(peer, "liveness", "pass");
    }
    const interests = app === "ntwrk"
      ? { interests: ["hiking", "board_games"], wants: [{ objective: "make a few new friends in the city", category: "social" as const }] }
      : { interests: ["climbing"] };
    const world = new Mini([
      { id: recipient, name: "Ari", age: fixture.teen ? 18 : 30, area: "Greenpoint", ...interests },
      { id: peer, name: "Blair", age: fixture.teen ? 17 : 18, area: "Greenpoint", ...interests },
    ], { app, inlineJudge: simulatedReviewJudge({ exceptions: false }), plans: false, growth: false });
    world.clock.set(clock.now());
    Object.assign(world.members[1]!, { birthKey: Number(peerBirthdate.replaceAll("-", "")), birthExact: true, ageCheckPassed: true });
    if (fixture.teen) Object.assign(world.members[0]!, { birthKey: 20080601, birthExact: true, ageCheckPassed: true });
    else for (const memberId of roster) world.facets.push({ id: `${memberId}:verified-before-booking`, memberId, kind: "fact", value: "Staff verified",
      tags: ["verify:age:pass", "verify:liveness:pass"], scope: "agent_private", provenance: "vouched", confidence: 1 });
    await world.onboard(...roster);
    if (app === "ntwrk") {
      await world.say(peer, "Can you help me make a few new friends in the city?");
      await world.net.tick(world.clock.now());
    } else if (fixture.teen) await world.say(peer, "Can you find me a regular climbing partner?");
    else world.propose(roster);
    await world.answerProbes(roster);
    const ready = world.net.exportState();
    const booked = ready.opps.find(opportunity => opportunity.stage === "scheduled");
    expect(booked?.participants.toSorted()).toEqual(roster.toSorted());
    expect(booked?.teenRuleAt !== undefined).toBe(fixture.teen);
    clock.set(booked!.meetingAt! - 2 * HOUR);
    const rt = s.runtimeFor(app)!;
    const adapter = rt.adapter as BlooioAdapter;
    await sql`update network.members set prefs=prefs || ${{ quietHours: [0, 0] }}::jsonb where app_id=${app}`;
    await adapter.engaged(recipientPhone);
    await adapter.lineSafety("review");
    const id = "friendship-staff-verification-booking-fixture";
    await rt.unitOfWork(net => {
      net.importState({ ...net.exportState(), members: ready.members, opps: ready.opps });
      rt.unit.sends.push({ id, memberId: recipient, to: recipientPhone, kind: "transactional", type: "proposal",
        oppId: booked!.id, bookingRoster: roster, body: "Your meeting at the park is booked.", proactive: false, system: false, ts: clock.now() });
    });
    expect(await adapter.queue.statusOf(id)).toBe(fixture.teen && !fixture.age ? "suppressed_ineligible" : "retry_scheduled");

    const personId = (await s.accounts.personFor(recipientPhone))!.id;
    const addUpdate = async (eventType: string) => {
      const summary = `Booking update ${eventType}.`;
      await s.notify!.add({ personId, app, eventType, subjectId: booked!.id, urgency: "normal", summary }, clock.now());
      return summary;
    };
    const readUpdates = async () => (await s.updatesFor(personId, app, "web", undefined, () => true)).map(item => item.summary);
    const readUpdate = async (eventType: string) => {
      const summary = await addUpdate(eventType);
      return (await readUpdates()).includes(summary);
    };
    if (fixture.teen && fixture.delivered) {
      const unread = await addUpdate("before-failure");
      await verify(peer, "age", "fail");
      await verify(peer, "age", "pass");
      expect(await readUpdates()).toContain(unread);
      const retired = await addUpdate("during-failure");
      await verify(peer, "age", "fail");
      expect(await readUpdates()).not.toContain(retired);
      await verify(peer, "age", "pass");
      expect(await readUpdates()).not.toContain(retired);
    }
    if ("expires" in fixture) {
      const validTo = clock.now() + (fixture.expires === "claim" ? HOUR : MINUTE);
      await sql`update network.facets set valid_to=${new Date(validTo)} where app_id=${app} and id=${peer + ":verify:age"}`;
      expect(await readUpdate("proposal")).toBe(true);
    }
    const peerReady = async () => (await rt.relayParties([peer])).get(peer)?.teenReady;
    if (app === "ntwrk") {
      await web.login("friendship", peerPhone);
      expect((await web.json("friendship", "POST", "/api/join", {
        firstName: "Blair", birthdate: peerBirthdate, consent: { sms: true, wording: APPS.friendship.consent.text },
      })).status).toBe(200);
      const linked = (await memberOf("friendship", peerPhone))!.id;
      expect(await peerReady()).toBe(true);
      const other = s.runtimeFor("friendship")!;
      expect((await other.relayParties([linked])).get(linked)?.teenReady).toBe(false);
      await verify(linked, "age", "fail", "friendship");
      await verify(linked, "liveness", "pass", "friendship");
      await verify(peer, "age", "pass");
      await sql`insert into network.facets(app_id,id,member_id,kind,value,tags,privacy_scope,provenance,source,status,valid_from)
        values ('friendship','pending-retry',${linked},'fact','pending',array['verify:age:pending'],'agent_private','vouched','staff','confirmed',${new Date(clock.now())})`;
      const current = await rt.scoped(tx => loadSnapshot(tx, clock.now(), { app }));
      expect(current.members.find(member => member.id === peer)?.ageCheckFailed).toBe(true);
      expect(current.facets.some(facet => facet.tags.includes("verify:age:fail"))).toBe(false);
      expect(await peerReady()).toBe(false);
    } else if (fixture.age === "fail") await verify("checkRecipient" in fixture ? recipient : peer, "age", "fail");
    if (fixture.liveness === "fail") await verify(peer, "liveness", "fail");
    await adapter.lineSafety(undefined);
    clock.advance(HOUR);
    if ("expires" in fixture) expect(await readUpdate("reminder")).toBe(fixture.expires === "claim");
    await adapter.engaged(recipientPhone);
    if ("expires" in fixture && fixture.expires === "claim") {
      let delivery: Promise<void> | undefined;
      try {
        await sql.begin(async tx => {
          const [lock] = await tx<{ pid: number }[]>`select pg_backend_pid() as pid from platform.people
            where id=(select person_id from network.members where app_id=${app} and id=${peer}) for update`;
          if (!lock) throw new Error("Missing booking peer");
          delivery = rt.deliver();
          await expect.poll(async () => (await sql<{ waiting: boolean }[]>`select exists (select 1 from pg_stat_activity
            where datname=current_database() and ${lock.pid}::int=any(pg_blocking_pids(pid))) as waiting`)[0]?.waiting,
          { timeout: 5_000 }).toBe(true);
          clock.advance(1);
        });
      } finally { await delivery; }
    } else await rt.deliver();
    const [row] = await sql`select status, attempts, note from platform.outbound where id=${id}`;
    expect({ status: row?.status, attempts: Number(row?.attempts), providerCalled: delivered.some(request => request.idempotencyKey === `tn:${id}`) }, row?.note)
      .toEqual(fixture.delivered
        ? { status: "sent", attempts: 1, providerCalled: true }
        : { status: "suppressed_ineligible", attempts: 0, providerCalled: false });
    if (app === "ntwrk") {
      const linked = (await memberOf("friendship", peerPhone))!.id;
      await verify(linked, "age", "pass", "friendship");
      expect(await peerReady()).toBe(true);
      expect(await adapter.queue.statusOf(id)).toBe("suppressed_ineligible");
    }
  }, T);

  test("an unresolved age failure follows its person through app leave and a number change until the same app resolves it or the account is erased", async () => {
    await fresh();
    const clock = new SimClock(START);
    const { s, otp } = service(clock);
    const web = site(s, clock, otp);
    const first = newPhone(), next = newPhone();
    const join = async (app: "ntwrk" | "friendship", phone: string) => {
      web.forget(app);
      await web.login(app, phone);
      expect((await web.json(app, "POST", "/api/join", {
        firstName: "Blair", birthdate: "2008-06-01", consent: { sms: true, wording: APPS[app].consent.text },
      })).status).toBe(200);
      return (await memberOf(app, phone))!.id;
    };
    const verify = async (app: "ntwrk" | "friendship", id: string, result: "pass" | "fail") => {
      const response = await staff(s, "saf-tok", "POST", `/apps/${app}/members/${id}/verify`, { check: "age", result, note: "current age review" });
      expect(await response.json()).toEqual({ ok: true });
    };
    expect(await s.accounts.invite(APPS.ntwrk, first)).toBeDefined();
    const peer = await join("ntwrk", first);
    const former = await join("friendship", first);
    const personId = (await s.accounts.personFor(first))!.id;
    const owner = { e164: first, personId };
    const ready = async (app: "ntwrk" | "friendship", id: string) => (await s.runtimeFor(app)!.relayParties([id])).get(id)?.teenReady;
    await verify("ntwrk", peer, "pass");
    await verify("friendship", former, "fail");
    expect(await ready("ntwrk", peer)).toBe(false);
    expect(await s.accounts.leave(APPS.friendship, owner)).toBe(true);
    expect(await sql`select id from network.facets where member_id=${former}`).toEqual([]);
    expect(await ready("ntwrk", peer)).toBe(false);
    expect(await s.accounts.startNumberChange(APPS.ntwrk, owner, next, true, async () => true)).toEqual({ ok: true });
    expect(await s.accounts.confirmNumberChange(owner, async () => true)).toMatchObject({ ok: true, personId });
    const moved = { e164: next, personId };
    await verify("ntwrk", peer, "pass");
    const replacement = await join("friendship", next);
    expect(replacement).not.toBe(former);
    expect(await ready("ntwrk", peer)).toBe(false);
    await verify("friendship", replacement, "pass");
    expect(await ready("ntwrk", peer)).toBe(true);
    expect(await s.accounts.leave(APPS.friendship, moved)).toBe(true);
    const current = await join("friendship", next);
    expect(await ready("friendship", current)).toBe(false);
    expect(await ready("ntwrk", peer)).toBe(true);
    await verify("friendship", current, "fail");
    let interrupted = false;
    s.onForget(ctx => {
      if (!interrupted && ctx.memberId === current) {
        interrupted = true;
        throw new Error("interrupted after first app cleanup");
      }
    });
    await expect(s.accounts.deleteAll(moved)).rejects.toThrow("interrupted after first app cleanup");
    expect((await memberOf("ntwrk", next))!.id).toBe(peer);
    expect(await ready("ntwrk", peer)).toBe(false);
    expect(await s.accounts.deleteAll(moved)).toBe(true);
    expect(await sql`select person_id from platform.age_check_carryovers where person_id=${personId}`).toEqual([]);
  }, T);

  // spec/travelPresence.md, "Story: Use my travel dates for matching"
  test("friendship matching uses bounded trips and drops them at the end", async () => {
    await fresh();
    const clock = new SimClock(START);
    const { s, otp } = service(clock);
    const web = site(s, clock, otp);
    const phone = newPhone();
    await web.login("friendship", phone);
    expect((await web.join("friendship", 30, "Ari")).status).toBe(200);
    const id = (await memberOf("friendship", phone))!.id;
    const now = clock.now(), from = now + HOUR, to = now + 2 * HOUR, end = now + 3 * HOUR;
    await sql`insert into network.presence (app_id, member_id, city, type, from_at, to_at) values
      ('friendship', ${id}, 'sf', 'temporary', ${new Date(from)}, ${new Date(to)}),
      ('friendship', ${id}, 'la', 'temporary', ${new Date(now - HOUR)}, ${new Date(now)}),
      ('friendship', ${id}, 'la', 'temporary', null, null),
      ('friendship', ${id}, 'la', 'temporary', ${new Date(to)}, ${new Date(from)})`;

    const snapshot = await loadSnapshot(sql, now, { app: "friendship", city: "sf" });
    expect(snapshot.members.map(m => m.id)).toEqual([id]);
    expect(snapshot.presence.filter(p => p.type === "temporary").map(p => [p.city, p.from, p.to])).toEqual([["sf", from, to]]);
    const world = new World(snapshot, resolveConfig({ seed: 1 }), localEmbed, friendshipPack);
    expect([...world.location(id, now, end)]).toEqual([["nyc", [[now, from], [to, end]]], ["sf", [[from, to]]]]);
    expect(presentInNyc(snapshot, id, now, from)).toBe(true);
    expect(presentInNyc(snapshot, id, from, to)).toBe(false);
    expect(presentInNyc(snapshot, id, to, end)).toBe(true);
    expect((await loadSnapshot(sql, to, { app: "friendship", city: "sf" })).members).toEqual([]);
    expect((await loadSnapshot(sql, to, { app: "friendship", city: "sf", homeCities: ["nyc"] })).members.map(m => m.id)).toEqual([id]);
  }, T);

  test("staff with safety on one app hold on that app only and cannot ban; the audit never counts the person's apps", async () => {
    await fresh();
    const clock = new SimClock(START);
    const { s, otp } = service(clock, { tokens: "safety@career:career-safety-tok,safety:saf-tok" });
    const web = site(s, clock, otp);
    const ana = newPhone();
    await web.login("love", ana);
    expect((await web.join("love", 30, "Ana")).status).toBe(200);
    await web.login("career", ana);
    expect((await web.join("career", 30, "Ana")).status).toBe(200);
    const career = (await memberOf("career", ana))!.id, love = (await memberOf("love", ana))!.id;
    const held = async (app: AppId, id: string) => {
      const st = (await sql`select state from network.network_state where id = ${`${app}:nyc`}`)[0]?.state;
      const x = typeof st === "string" ? JSON.parse(st) : st;
      return (x?.trust ?? []).some((t: any) => t.id === id && t.level === "hold");
    };
    // Before the fix a career-only reviewer held the person on slop.date too, and the audit row said "apps: 2".
    const localHold = await staff(s, "career-safety-tok", "POST", "/apps/career/safety/hold", { memberId: career, note: "report after an interview" });
    expect([localHold.status, await localHold.json()]).toEqual([200, { reach: "app", ok: true }]);
    expect([await held("career", career), await held("love", love)]).toEqual([true, false]);
    expect(await (await staff(s, "career-safety-tok", "POST", "/apps/career/safety/ban", { memberId: career, by: "phone", note: "repeated reports" })).json()).toEqual({ ok: false, reason: "needs_safety_everywhere" });
    expect((await sql`select count(*)::int as n from platform.bans`)[0].n).toBe(0);
    const details = (await sql`select detail from network.staff_audit where action = 'safety'`).map((r: any) => (typeof r.detail === "string" ? JSON.parse(r.detail) : r.detail));
    for (const d of details) expect("apps" in d).toBe(false);
    // Safety on every app: the hold reaches every app.
    expect((await staff(s, "saf-tok", "POST", "/apps/career/safety/hold", { memberId: career, note: "cross-app review" })).status).toBe(200);
    expect(await held("love", love)).toBe(true);
  }, T);

  test("scoped staff holds survive leave, restart and rejoin until an authorized app lift", async () => {
    // spec/staffSafetyService.md, "A staff hold survives ordinary app membership changes"
    await fresh();
    const clock = new SimClock(START);
    const tokens = "safety@career:career-safety-tok,safety@love:love-safety-tok,safety:saf-tok";
    const initial = service(clock, { tokens });
    const phone = newPhone();
    let web = site(initial.s, clock, initial.otp);
    await web.login("love", phone);
    expect((await web.join("love", 30, "Ari")).status).toBe(200);
    await web.login("career", phone);
    expect((await web.join("career", 30, "Ari")).status).toBe(200);
    const former = (await memberOf("career", phone))!.id;
    const loveId = (await memberOf("love", phone))!.id;
    const status = async (app: AppId, id: string) => {
      const snapshot = await loadSnapshot(sql, clock.now(), { app });
      return (snapshot.members.find(member => member.id === id) as { accountStatus: string } | undefined)?.accountStatus;
    };
    expect(await (await staff(initial.s, "career-safety-tok", "POST", "/apps/career/safety/hold", { memberId: former, note: "local safety review" })).json()).toEqual({ reach: "app", ok: true });
    expect(await status("career", former)).toBe("restricted");
    expect(await status("love", loveId)).toBe("active");
    expect(await text(initial.s, clock, phone, "leave peon.biz")).toBe("left");
    expect(await memberOf("career", phone)).toBeUndefined();
    await initial.s.close();

    const restarted = service(clock, { tokens });
    await restarted.s.start();
    web = site(restarted.s, clock, restarted.otp);
    await web.login("career", phone);
    expect((await web.join("career", 30, "Ari")).status).toBe(200);
    const current = (await memberOf("career", phone))!.id;
    expect(current).not.toBe(former);
    expect(await status("career", current)).toBe("restricted");
    const [serviceProjection] = await sql.begin(async tx => {
      await tx`set local role network_service`;
      await tx`select set_config('app.app_id','career',true)`;
      return tx`select staff_held from platform.matching_ages where app_id='career' and member_id=${current}`;
    });
    expect(serviceProjection).toEqual({ staff_held: true });
    const lift = (app: AppId, token: string, memberId: string) => staff(restarted.s, token, "POST", `/apps/${app}/safety/lift`, { memberId, note: "staff resolved review" });
    expect(await (await lift("career", "career-safety-tok", current)).json()).toEqual({ ok: true });
    expect(await status("career", current)).toBe("active");

    expect(await (await staff(restarted.s, "saf-tok", "POST", "/apps/career/safety/hold", { memberId: current, note: "global safety review" })).json()).toEqual({ reach: "all", ok: true });
    expect(await (await lift("career", "career-safety-tok", current)).json()).toEqual({ ok: false, reason: "needs_safety_everywhere" });
    expect(await status("career", current)).toBe("restricted");
    expect(await (await lift("career", "saf-tok", current)).json()).toEqual({ ok: true });
    expect(await status("career", current)).toBe("active");
    expect(await status("love", loveId)).toBe("restricted");
    expect(await (await lift("love", "love-safety-tok", loveId)).json()).toEqual({ ok: false, reason: "needs_safety_everywhere" });

    clock.advance(HOUR);
    await web.login("friendship", phone);
    expect((await web.join("friendship", 30, "Ari")).status).toBe(200);
    const friendshipId = (await memberOf("friendship", phone))!.id;
    expect(await status("friendship", friendshipId)).toBe("restricted");
    expect(await (await lift("friendship", "saf-tok", friendshipId)).json()).toEqual({ ok: true });
    expect(await status("friendship", friendshipId)).toBe("active");
    expect(await status("love", loveId)).toBe("restricted");

    const person = (await restarted.s.accounts.personFor(phone))!;
    expect(await sql`select app_id from platform.staff_safety_holds where person_id=${person.id}`).toEqual([{ app_id: null }]);
    expect(await restarted.s.accounts.deleteAll({ e164: phone, personId: person.id })).toBe(true);
    expect(await sql`select app_id from platform.staff_safety_holds where person_id=${person.id}`).toEqual([{ app_id: null }]);
  }, T);

  test("an automatic hard hold committed after leave admission survives the atomic forget", async () => {
    // spec/staffSafetyService.md, "A committed trust hold follows the person through ordinary app leave"
    await fresh();
    const clock = new SimClock(START);
    const { s, otp } = service(clock, { tokens: "safety@career:career-safety-tok" });
    const web = site(s, clock, otp);
    const phone = newPhone(), watchPhone = newPhone();
    for (const [app, e164, name] of [["love", phone, "Ari"], ["career", phone, "Ari"], ["career", watchPhone, "Blair"]] as const) {
      await web.login(app, e164);
      expect((await web.join(app, 30, name)).status).toBe(200);
    }
    const person = (await s.accounts.personFor(phone))!;
    const watchPerson = (await s.accounts.personFor(watchPhone))!;
    const former = (await memberOf("career", phone))!.id;
    const watchId = (await memberOf("career", watchPhone))!.id;
    const love = (await memberOf("love", phone))!.id;
    const rt = s.runtimeFor("career")!;
    await rt.unitOfWork(n => {
      for (const id of [former, watchId]) n.trust.add(id, clock.now(), "block_abuse", WATCH);
    });

    const beginAppLeave = s.people.beginAppLeave.bind(s.people);
    s.people.beginAppLeave = async request => {
      const admission = await beginAppLeave(request);
      if (admission.ok && admission.membership?.memberId === former) await rt.unitOfWork(n => {
        // The simulator supplies committed report evidence between the consent write and runtime forget.
        expect(n.trust.report(former, "fixture-counterpart", clock.now(), { met: true })).toBeGreaterThan(0);
        expect(n.trust.level(former)).toBe("hold");
      });
      return admission;
    };
    try {
      expect(await text(s, clock, phone, "leave peon.biz")).toBe("left");
    } finally {
      s.people.beginAppLeave = beginAppLeave;
    }
    expect(await text(s, clock, watchPhone, "leave peon.biz")).toBe("left");
    expect(await sql`select app_id from platform.staff_safety_holds where person_id=${person.id}`).toEqual([{ app_id: "career" }]);
    expect(await sql`select origin from platform.staff_safety_holds where person_id=${person.id}`).toEqual([{ origin: "automatic_carryover" }]);
    expect(await sql`select app_id from platform.staff_safety_holds where person_id=${watchPerson.id}`).toEqual([]);
    expect(await memberOf("career", phone)).toBeUndefined();

    await web.login("career", phone);
    expect((await web.join("career", 30, "Ari")).status).toBe(200);
    const current = (await memberOf("career", phone))!.id;
    expect(current).not.toBe(former);
    expect(await sql`select app_id,staff_held from platform.matching_ages where member_id in (${current},${love}) order by app_id`)
      .toEqual([{ app_id: "career", staff_held: true }, { app_id: "love", staff_held: false }]);
    const lifted = await staff(s, "career-safety-tok", "POST", "/apps/career/safety/lift", { memberId: current, note: "staff resolved review" });
    expect(await lifted.json()).toEqual({ ok: true });
    expect(await sql`select app_id from platform.staff_safety_holds where person_id=${person.id}`).toEqual([]);
    expect(await sql`select staff_held from platform.matching_ages where app_id='career' and member_id=${current}`).toEqual([{ staff_held: false }]);
  }, T);

  test.each(["staff review", "account erasure"] as const)("an open report follows ordinary app leave until %s", async disposition => {
    // spec/safetyCase.md, "The exact open report follows its subject through ordinary app leave"
    await fresh();
    const clock = new SimClock(START);
    const tokens = "safety:saf-tok,safety@friendship:friendship-safety-tok";
    const delivered: SendRequest[] = [];
    const options: Partial<ServiceOptions> = { tokens,
      adapter: (_net, runtime) => runtime.app.id !== "friendship" ? new DryRunAdapter(() => {}) : new BlooioAdapter({
        app: "friendship", city: "nyc", from: "+12125550199", clock, log: () => {},
        provider: { kind: "sim", send: async request => {
          delivered.push(request);
          return { providerMessageId: `report-carryover:${request.idempotencyKey}`, status: "sent" };
        } },
      }),
    };
    const { s, otp } = service(clock, options);
    const web = site(s, clock, otp);
    const subjectPhone = newPhone(), reporterPhone = newPhone(), peerPhone = newPhone();
    for (const [app, phone, name] of [["friendship", subjectPhone, "Ari"], ["love", subjectPhone, "Ari"],
      ["friendship", reporterPhone, "Blair"], ["friendship", peerPhone, "Casey"]] as const) {
      await web.login(app, phone);
      expect((await web.join(app, 30, name)).status).toBe(200);
    }
    const person = (await s.accounts.personFor(subjectPhone))!;
    const former = (await memberOf("friendship", subjectPhone))!.id;
    const reporter = (await memberOf("friendship", reporterPhone))!.id;
    const otherApp = (await memberOf("love", subjectPhone))!.id;
    const rt = s.runtimeFor("friendship")!;
    const bookedPair = async (first: string, second: string, otherName: string) => {
      const world = new Mini([{ id: first, name: "Ari", age: 30, area: "Greenpoint", interests: ["hiking"] },
        { id: second, name: otherName, age: 30, area: "Greenpoint", interests: ["hiking"] }],
        { app: "friendship", inlineJudge: simulatedReviewJudge({ exceptions: false }), plans: false, growth: false });
      world.clock.set(clock.now());
      world.verify(first, second);
      await world.onboard(first, second);
      const opportunityId = world.propose([first, second]);
      await world.answerProbes([first, second]);
      const state = world.net.exportState();
      const opportunity = state.opps.find(candidate => candidate.id === opportunityId)!;
      expect(opportunity.stage).toBe("scheduled");
      return { state, opportunity };
    };
    await verifyFriendshipAdults(s, former, reporter);
    const booked = await bookedPair(former, reporter, "Blair");
    await rt.unitOfWork(net => net.importState({ ...net.exportState(), members: booked.state.members, opps: booked.state.opps }));
    expect(await text(s, clock, reporterPhone, "report Ari, he was rude and kept texting me")).toBe("handled");
    expect(await text(s, clock, reporterPhone, "report Ari, he never showed up")).toBe("handled");
    expect(await rt.readState(net => net.trust.level(former))).toBe("ok");
    const beginLeave = s.people.beginAppLeave.bind(s.people);
    s.people.beginAppLeave = async input => {
      const admission = await beginLeave(input);
      if (admission.ok && admission.membership?.memberId === former) {
        expect(await text(s, clock, reporterPhone, "report Ari, he asked me for money")).toBe("handled");
      }
      return admission;
    };
    try {
      expect(await text(s, clock, subjectPhone, "leave friends.help")).toBe("left");
    } finally { s.people.beginAppLeave = beginLeave; }
    const reports = (await rt.pg.load())!.reports!.filter(report => report.subjectId === former);
    expect(reports.map(report => [report.kind, report.met])).toEqual([["harassment", true], ["no_show", true], ["scam", true]]);
    const harassment = reports[0]!.id, scam = reports[2]!.id;
    const carryovers = () => sql`select app_id,origin_runtime_id,report_id from platform.report_safety_carryovers
      where person_id=${person.id} order by report_id`;
    expect(await carryovers()).toEqual([harassment, scam].map(report_id => ({ app_id: "friendship", origin_runtime_id: "friendship:nyc", report_id })));
    expect(await sql`select origin from platform.staff_safety_holds where person_id=${person.id}`).toEqual([]);
    expect(await memberOf("friendship", subjectPhone)).toBeUndefined();
    await s.close();

    const restarted = service(clock, options);
    await restarted.s.start();
    if (disposition === "account erasure") {
      expect(await restarted.s.accounts.deleteAll({ e164: subjectPhone, personId: person.id })).toBe(true);
      expect(await carryovers()).toEqual([]);
      return;
    }
    const browser = site(restarted.s, clock, restarted.otp);
    await browser.login("friendship", subjectPhone);
    expect((await browser.join("friendship", 30, "Ari")).status).toBe(200);
    const current = (await memberOf("friendship", subjectPhone))!.id;
    expect(current).not.toBe(former);
    const status = () => sql`select app_id,staff_held,report_held from platform.matching_ages
      where member_id in (${current},${otherApp}) order by app_id`;
    const other = { app_id: "love", staff_held: false, report_held: false };
    expect(await status()).toEqual([{ app_id: "friendship", staff_held: false, report_held: true }, other]);
    const active = restarted.s.runtimeFor("friendship")!, adapter = active.adapter as BlooioAdapter;
    const peer = (await memberOf("friendship", peerPhone))!.id;
    await verifyFriendshipAdults(restarted.s, current, peer);
    await sql`update network.members set prefs=prefs || ${{ quietHours: [0, 0] }}::jsonb where app_id='friendship'`;
    const queueBookingReply = async (id: string) => {
      const next = await bookedPair(current, peer, "Casey");
      clock.set(next.opportunity.meetingAt! - 2 * HOUR);
      await adapter.engaged(peerPhone);
      await active.unitOfWork(net => {
        net.importState({ ...net.exportState(), members: next.state.members, opps: next.state.opps });
        // A causal reply can pass the recipient preflight. The locked claim also checks the roster.
        active.unit.sends.push({ id, memberId: peer, to: peerPhone, kind: "reply", type: "proposal", oppId: next.opportunity.id,
          bookingRoster: next.opportunity.participants, body: "Your meeting at the park is booked.", proactive: false, system: false, ts: clock.now() });
      });
    };
    await adapter.lineSafety("review");
    const messageId = "report-carryover-booking-fixture";
    await queueBookingReply(messageId);
    expect(await adapter.queue.statusOf(messageId)).toBe("retry_scheduled");
    await adapter.lineSafety(undefined);
    clock.advance(HOUR);
    await adapter.engaged(peerPhone);
    await active.deliver();
    expect(await sql`select status,note,attempts from platform.outbound where id=${messageId}`)
      .toEqual([{ status: "suppressed_ineligible", note: "opportunity_roster_blocked", attempts: 0 }]);
    expect(delivered.some(request => request.idempotencyKey === `tn:${messageId}`)).toBe(false);

    const decide = async (action: string, body: object, app: AppId = "friendship", token = "friendship-safety-tok") =>
      (await staff(restarted.s, token, "POST", `/apps/${app}/safety/${action}`, { ...body, note: "staff reviewed the report" })).json();
    expect(await decide("dismiss", { reportId: harassment }, "love", "saf-tok")).toEqual({ ok: false, reason: "unknown_report" });
    expect(await decide("hold", { memberId: former })).toEqual({ reach: "app", ok: false, reason: "unknown_member" });
    expect(await decide("ban", { memberId: former, reportId: harassment, by: "person" }, "friendship", "saf-tok"))
      .toEqual({ ok: false, reason: "no_person" });
    expect(await decide("hold", { memberId: current, reportId: harassment })).toEqual({ reach: "app", ok: false, reason: "unknown_report" });
    expect(await decide("hold", { memberId: former, reportId: scam })).toEqual({ reach: "app", ok: true });
    expect(await status()).toEqual([{ app_id: "friendship", staff_held: true, report_held: true }, other]);
    expect(await decide("lift", { memberId: current })).toEqual({ ok: true });
    expect(await status()).toEqual([{ app_id: "friendship", staff_held: false, report_held: true }, other]);
    expect(await decide("dismiss", { reportId: harassment })).toEqual({ ok: true });
    expect(await decide("dismiss", { reportId: harassment })).toEqual({ ok: false, reason: "already_dismissed" });
    expect(await carryovers()).toEqual([]);
    expect(await status()).toEqual([{ app_id: "friendship", staff_held: false, report_held: false }, other]);
    const clearedId = "report-carryover-cleared-booking-fixture";
    await queueBookingReply(clearedId);
    expect(await adapter.queue.statusOf(clearedId)).toBe("sent");
    expect(delivered.some(request => request.idempotencyKey === `tn:${clearedId}`)).toBe(true);
  }, T);

  test("an exact minor report from a stranger restricts matching after signed app leave and rejoin", async () => {
    await fresh();
    const clock = new SimClock(START);
    const secret = "synthetic-minor-report-carryover-turn-secret";
    const options = { env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: secret } };
    const { s, otp } = service(clock, options);
    await s.start();
    const web = site(s, clock, otp);
    const subjectPhone = newPhone(), reporterPhone = newPhone();
    for (const [app, phone, name] of [["friendship", subjectPhone, "Ari"], ["career", subjectPhone, "Ari"],
      ["friendship", reporterPhone, "Blair"]] as const) {
      await web.login(app, phone);
      expect((await web.join(app, 30, name)).status).toBe(200);
    }
    const person = (await s.accounts.personFor(subjectPhone))!;
    const former = (await memberOf("friendship", subjectPhone))!.id;
    const other = (await memberOf("career", subjectPhone))!.id;
    const reporter = (await memberOf("friendship", reporterPhone))!.id;
    const signed = async (from: string, messageId: string, text: string) => {
      clock.advance(MINUTE);
      const input: TurnRequest = { app: publicAppId("friendship"), channel: "blooio", transport: "imessage", from, to: null,
        messageId, text, receivedAt: clock.now() };
      const body = JSON.stringify(input);
      const headers = await svcSign(secret, { method: "POST", path: TURN_PATH, id: messageId, body, nowS: Math.floor(clock.now() / 1000) });
      const response = await s.fetch(new Request("http://localhost" + TURN_PATH, { method: "POST", body, headers }));
      expect(response.status).toBe(200);
      return await response.json() as TurnResponse;
    };
    expect(await signed(reporterPhone, "stranger-minor-report", "report Ari, he's only 15")).toMatchObject({
      outcome: "handled", app: publicAppId("friendship"),
    });
    const initial = s.runtimeFor("friendship")!;
    const state = await initial.pg.load();
    expect(state?.members.find(member => member.id === former)).toMatchObject({ minor: true, minorReported: true });
    const report = state?.reports?.find(item => item.subjectId === former);
    expect(report).toMatchObject({ reporterId: reporter, kind: "minor", met: false, status: "open" });
    expect(await initial.readState(net => net.trust.level(former))).toBe("ok");
    const reportId = report!.id;

    expect(await signed(subjectPhone, "minor-report-subject-leave", "leave friends.help")).toMatchObject({
      outcome: "handled", app: publicAppId("friendship"), replies: [expect.any(String)],
      consent: { state: "opted_out", scope: "app", app: publicAppId("friendship") },
    });
    expect(await memberOf("friendship", subjectPhone)).toBeUndefined();
    await s.close();

    const restarted = service(clock, options);
    await restarted.s.start();
    const browser = site(restarted.s, clock, restarted.otp);
    await browser.login("friendship", subjectPhone);
    expect((await browser.join("friendship", 30, "Ari")).status).toBe(200);
    const current = (await memberOf("friendship", subjectPhone))!.id;
    expect(current).not.toBe(former);
    expect((await restarted.s.accounts.personFor(subjectPhone))?.id).toBe(person.id);
    const matching = () => sql`select app_id,staff_held,report_held from platform.matching_ages
      where member_id in (${current},${other}) order by app_id`;
    const unaffected = { app_id: "career", staff_held: false, report_held: false };
    const restricted = [unaffected, { app_id: "friendship", staff_held: false, report_held: true }];
    expect(await matching()).toEqual(restricted);
    const carryovers = () => sql`select app_id,origin_runtime_id,report_id from platform.report_safety_carryovers
      where person_id=${person.id}`;
    expect(await carryovers()).toEqual([{ app_id: "friendship", origin_runtime_id: "friendship:nyc", report_id: reportId }]);

    const dismiss = async (app: AppId) => (await staff(restarted.s, "saf-tok", "POST", `/apps/${app}/safety/dismiss`, {
      reportId, note: "staff reviewed the age report",
    })).json();
    expect(await dismiss("career")).toEqual({ ok: false, reason: "unknown_report" });
    expect(await matching()).toEqual(restricted);
    expect(await dismiss("friendship")).toEqual({ ok: true });
    expect(await carryovers()).toEqual([]);
    expect(await matching()).toEqual([unaffected, { app_id: "friendship", staff_held: false, report_held: false }]);
  }, T);

  test.each(["hold", "ban"] as const)("a committed global %s stops queued peer delivery while a related runtime is still waiting", async decision => {
    // spec/outboundAdmission.md, "Recheck blocks between the participants before contact"
    await fresh();
    const clock = new SimClock(START);
    const delivered: SendRequest[] = [];
    const { s, otp } = service(clock, {
      adapter: (_net, runtime) => runtime.app.id !== "friendship" ? new DryRunAdapter(() => {}) : new BlooioAdapter({
        app: "friendship", city: "nyc", from: "+12125550199", clock, log: () => {},
        provider: { kind: "sim", send: async request => {
          delivered.push(request);
          return { providerMessageId: `safety-fixture:${request.idempotencyKey}`, status: "sent" };
        } },
      }),
    });
    const phone = newPhone(), recipientPhone = newPhone();
    const web = site(s, clock, otp);
    for (const [app, e164, name] of [["love", phone, "Ari"], ["friendship", phone, "Ari"], ["friendship", recipientPhone, "Blair"]] as const) {
      await web.login(app, e164);
      expect((await web.join(app, 30, name)).status).toBe(200);
    }
    const loveId = (await memberOf("love", phone))!.id;
    const peerId = (await memberOf("friendship", phone))!.id, recipient = (await memberOf("friendship", recipientPhone))!.id;
    await verifyFriendshipAdults(s, peerId, recipient);
    const rt = s.runtimeFor("friendship")!;
    const adapter = rt.adapter as BlooioAdapter;
    const world = new Mini([{ id: peerId, name: "Ari", age: 30, area: "Greenpoint", interests: ["hiking"] },
      { id: recipient, name: "Blair", age: 30, area: "Greenpoint", interests: ["hiking"] }],
      { app: "friendship", inlineJudge: simulatedReviewJudge({ exceptions: false }), plans: false, growth: false });
    world.clock.set(clock.now());
    world.verify(peerId, recipient);
    await world.onboard(peerId, recipient);
    const opportunityId = world.propose([peerId, recipient]);
    await world.answerProbes([peerId, recipient]);
    const ready = world.net.exportState();
    const booked = ready.opps.find(opportunity => opportunity.id === opportunityId)!;
    expect(booked.stage).toBe("scheduled");
    clock.set(booked.meetingAt! - 2 * HOUR);
    await sql`update network.members set prefs=prefs || ${{ quietHours: [0, 0] }}::jsonb where app_id='friendship'`;
    await adapter.engaged(recipientPhone);
    await adapter.lineSafety("review");
    const notice = "staff-restriction-queued-booking-fixture";
    await rt.unitOfWork(net => {
      net.importState({ ...net.exportState(), members: ready.members, opps: ready.opps });
      rt.unit.sends.push({ id: notice, memberId: recipient, to: recipientPhone, kind: "transactional", type: "proposal",
        oppId: opportunityId, body: "Your meeting at the park is booked.", proactive: false, system: false, ts: clock.now() });
    });
    expect(await adapter.queue.statusOf(notice)).toBe("retry_scheduled");

    let encountered!: () => void, resume!: () => void;
    const pendingProjection = new Promise<void>(resolve => { encountered = resolve; });
    const allowProjection = new Promise<void>(resolve => { resume = resolve; });
    const unit = rt.unitOfWork.bind(rt);
    rt.unitOfWork = async (fn, scheduling) => {
      encountered();
      await allowProjection;
      return unit(fn, scheduling);
    };
    const applying = staff(s, "saf-tok", "POST", `/apps/love/safety/${decision}`, {
      memberId: loveId, note: "reviewed global restriction", ...(decision === "ban" ? { by: "person" } : {}),
    });
    try {
      await Promise.race([pendingProjection, applying.then(() => { throw new Error("The restriction did not reach the related runtime"); })]);
      expect((await rt.pg.load())!.trust?.find(entry => entry.id === peerId)?.level).not.toBe("hold");
      await adapter.lineSafety(undefined);
      clock.advance(HOUR);
      await rt.deliver();
      expect(await adapter.queue.statusOf(notice)).toBe("suppressed_ineligible");
      expect(delivered.some(call => call.idempotencyKey === `tn:${notice}`)).toBe(false);
    } finally {
      resume();
      expect(await (await applying).json()).toEqual(decision === "hold" ? { reach: "all", ok: true } : { ok: true });
      rt.unitOfWork = unit;
    }
  }, T);
});
