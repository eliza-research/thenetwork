// spec/accountPrivacy.md, "Story: Staff carry out an export or erasure request sent to support"
import { spawnProcess } from "../../core/src/runtime/process.ts";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { MINUTE, SimClock } from "@thenetwork/core";
import { signBlooioPayload } from "../../blooio/src/blooio/webhook.ts";
import { dropTestDb, pgAvailable, TEST_PG_URL, testDb } from "../../db/test/pg.ts";
import { PgOAuthStore } from "../../mcp/src/pg-store.ts";
import type { AppId } from "../../platform/src/apps.ts";
import type { OtpProvider } from "../../platform/src/otp.ts";
import { maskPhone } from "../../platform/src/phone.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService, WEBHOOK_PATH } from "../service/service.ts";
import { createServiceMcp } from "../service/serve.ts";
import { START } from "./mini.ts";
import { backup } from "../../../apps/backup/backup.ts";
import { restore } from "../../../apps/backup/restore.ts";
import { backupCli, fakeBucket } from "../../../apps/backup/test-fixture.ts";

const T = 300_000;
const RESTORED = `restore_privacy_${process.pid}`;
const RESTORED_LOST = `restore_privacy_lost_${process.pid}`;
const BOOTED = `restore_privacy_boot_${process.pid}`;
const BOOT_ROLE = `privacy_boot_${process.pid}`;
const urlOf = (db: string) => Object.assign(new URL(TEST_PG_URL), { pathname: `/${db}` }).toString();
const ADMIN_URL = urlOf("postgres");
async function admin(q: string) { const sql = new SQL({ url: ADMIN_URL, max: 1 }); try { await sql.unsafe("set lock_timeout = '5s'"); await sql.unsafe(q); } finally { await sql.close(); } }

const SECRET = "whsec_privacy";
const NETS = [{ id: "ntwrk:nyc" }, { id: "love:nyc" }, { id: "career:nyc" }, { id: "friendship:nyc" }];
const REASON = "help@ntwrk.party request 2026-11-17";
let phoneSeq = 10;
const newPhone = () => `+121255502${String(++phoneSeq).padStart(2, "0")}`;

class FakeOtp implements OtpProvider {
  readonly name = "fake";
  readonly codes = new Map<string, string>();
  sent = 0;
  async send(e164: string) { this.sent++; const code = String(200000 + this.sent * 7919); this.codes.set(e164, code); return { code }; }
}

const open: NetworkService[] = [];
function service(clock: SimClock, url = TEST_PG_URL) {
  const otp = new FakeOtp();
  const s = new NetworkService({
    url, clock, instance: "privacy", log: () => {}, env: { PLATFORM_ENV: "dev" }, networks: NETS,
    tokens: "admin:adm-tok,safety:saf-tok,admin@love:love-admin-tok", webhookSecret: SECRET,
    network: { seed: 1 }, publicApi: { otp, minStartMs: 0, minVerifyMs: 0 }, photoStorage: null,
    adapter: () => new DryRunAdapter(() => {}),
  });
  open.push(s);
  return { s, otp };
}

let evt = 0;
async function text(s: NetworkService, clock: SimClock, from: string, body: string) {
  const n = ++evt;
  const raw = JSON.stringify({ id: `evt_p${n}`, type: "message.received", api_version: "2026-10-01", created_at: clock.now(), organization_id: "org_test", data: { message_id: `msg_p${n}`, sender: from, chat_id: from, text: body, protocol: "imessage" } });
  const res = await s.fetch(new Request(`http://127.0.0.1${WEBHOOK_PATH}`, { method: "POST", headers: { "content-type": "application/json", "x-blooio-signature": signBlooioPayload(SECRET, raw, Math.floor(clock.now() / 1000)) }, body: raw }));
  expect(res.status).toBe(200);
  clock.advance(MINUTE);
  return (await res.json()).result as string;
}
async function joinByText(s: NetworkService, clock: SimClock, phone: string, app: string, name: string) {
  expect(await text(s, clock, phone, app)).toBe("join_asked");
  expect(await text(s, clock, phone, `${name}, 32`)).toBe("joined");
}
interface StaffBody {
  ok?: boolean; error?: string; requestId?: string; personId?: string;
  items?: { kind: string; outcome: string; done: boolean }[];
  exports?: Record<string, { app: string; phone: string; membership: unknown; network: unknown }>;
}
const staff = async (s: NetworkService, token: string, path: string, b: unknown) => {
  const res = await s.fetch(new Request(`http://127.0.0.1:4848${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(b) }));
  return { status: res.status, body: await res.json() as StaffBody };
};
const liveMembers = (sql: SQL, personId: string) =>
  sql`select app_id, account_status from network.members where person_id = ${personId}::uuid and account_status <> 'removed' order by app_id` as Promise<{ app_id: AppId; account_status: string }[]>;

describe.skipIf(!pgAvailable)("support export and erasure, and the privacy replay of a restore (Postgres)", () => {
  let sql: SQL;
  beforeAll(async () => {
    await testDb();
    await admin(`drop database if exists ${RESTORED} with (force)`);
    await admin(`drop database if exists ${RESTORED_LOST} with (force)`);
    await admin(`drop database if exists ${BOOTED} with (force)`);
    sql = new SQL({ url: TEST_PG_URL, max: 2 });
  }, T);
  afterEach(async () => { for (const s of open.splice(0)) await s.close().catch(() => {}); });
  afterAll(async () => {
    await sql?.close();
    await dropTestDb();
    await admin(`drop database if exists ${RESTORED} with (force)`).catch(() => {});
    await admin(`drop database if exists ${RESTORED_LOST} with (force)`).catch(() => {});
    await admin(`drop database if exists ${BOOTED} with (force)`).catch(() => {});
    await admin(`drop role if exists ${BOOT_ROLE}`).catch(() => {});
    await admin(`drop role if exists ${BOOT_ROLE}_events`).catch(() => {});
  });
  const fresh = testDb;

  test("staff erase and export the confirmed holder of a number, and nobody else", async () => {
    await fresh();
    const clock = new SimClock(START);
    const { s, otp } = service(clock);
    const phone = newPhone(), other = newPhone();
    await joinByText(s, clock, phone, "love", "Ari");
    await joinByText(s, clock, other, "love", "Bea");
    const person = (await s.accounts.personFor(phone))!, otherPerson = (await s.accounts.personFor(other))!;
    const ask = { phone, operation: "erase", app: "love", reason: REASON };

    expect((await staff(s, "saf-tok", "/privacy/requests", ask)).status).toBe(403);
    expect((await staff(s, "love-admin-tok", "/privacy/requests", ask)).status).toBe(403);
    expect((await staff(s, "adm-tok", "/privacy/requests", { ...ask, reason: "x" })).status).toBe(400);
    expect((await staff(s, "adm-tok", "/privacy/requests", { ...ask, scope: "app" })).body).toEqual({ ok: false, error: "erase_covers_every_app" });

    const started = await staff(s, "adm-tok", "/privacy/requests", ask);
    expect(started.body).toMatchObject({ ok: true, personId: person.id, phone: maskPhone(phone), codeSent: true, memberships: [{ app: "love" }] });
    const code = otp.codes.get(phone)!;
    const confirm = (b: Record<string, unknown>) => staff(s, "adm-tok", `/privacy/requests/${started.body.requestId}/confirm`, { reason: REASON, ...b });

    expect(await confirm({ phone: other, personId: person.id, code })).toEqual({ status: 404, body: { ok: false, error: "request_unavailable" } });
    expect(await confirm({ phone, personId: otherPerson.id, code })).toEqual({ status: 409, body: { ok: false, error: "target_changed" } });
    expect(await confirm({ phone, personId: person.id, code: "999999" })).toEqual({ status: 403, body: { ok: false, error: "code_refused" } });
    expect(await s.accounts.personFor(phone)).toMatchObject({ id: person.id });

    const erased = await confirm({ phone, personId: person.id, code });
    expect(erased).toEqual({ status: 200, body: { ok: true, outcome: "erased", personId: person.id, phone: maskPhone(phone) } });
    expect(await s.accounts.personFor(phone)).toBeUndefined();
    expect(await s.people.isSuppressed(s.accounts.phoneHash(phone))).toBe(true);
    expect(await liveMembers(sql, person.id)).toEqual([]);
    expect(await liveMembers(sql, otherPerson.id)).toEqual([{ app_id: "love", account_status: "active" }]);
    expect(await confirm({ phone, personId: person.id, code })).toEqual({ status: 200, body: { ok: true, outcome: "erased", already: true } });

    const audit = (await s.audit.list({ actions: ["privacy_request", "privacy_confirm"], limit: 50 })).reverse()
      .filter(e => e.ok).map(e => `${e.action}:${(e.detail as { phase: string }).phase}`);
    expect(audit.slice(0, 2)).toEqual(["privacy_request:requested", "privacy_request:result"]);
    expect(audit).toContain("privacy_confirm:result");

    clock.advance(MINUTE);
    const exportStart = await staff(s, "adm-tok", "/privacy/requests", { phone: other, operation: "export", app: "love", scope: "app", reason: REASON });
    expect(exportStart.body).toMatchObject({ ok: true, personId: otherPerson.id });
    const exported = await staff(s, "adm-tok", `/privacy/requests/${exportStart.body.requestId}/confirm`, { phone: other, personId: otherPerson.id, code: otp.codes.get(other), reason: REASON });
    expect(exported.body).toMatchObject({ ok: true, outcome: "exported", personId: otherPerson.id });
    expect(Object.keys(exported.body.exports!)).toEqual(["love"]);
    expect(exported.body.exports!.love).toMatchObject({ app: "love", phone: other, membership: { state: "active", firstName: "Bea" } });
    expect(exported.body.exports!.love!.network).toMatchObject({ member: { name: "Bea" } });

    await sql`insert into platform.bans (id, scope, person_id, phone_hash, reason, banned_by, at)
      values ('ban_other_person', 'person', ${otherPerson.id}::uuid, null, 'confirmed by staff', 'staff:adm', ${new Date(clock.now())})`;
    expect(await s.accounts.banned(other)).toBe(true);
    clock.advance(MINUTE);
    const bannedStart = await staff(s, "adm-tok", "/privacy/requests", { phone: other, operation: "export", app: "love", scope: "app", reason: REASON });
    expect(bannedStart.body).toMatchObject({ ok: true, personId: otherPerson.id, codeSent: true });
    const bannedExported = await staff(s, "adm-tok", `/privacy/requests/${bannedStart.body.requestId}/confirm`, { phone: other, personId: otherPerson.id, code: otp.codes.get(other), reason: REASON });
    expect(bannedExported.body).toMatchObject({ ok: true, outcome: "exported", personId: otherPerson.id });
  }, T);

  test("a code given for the latest support request cannot confirm an older, different request", async () => {
    await fresh();
    const clock = new SimClock(START);
    const { s, otp } = service(clock);
    const phone = newPhone();
    await joinByText(s, clock, phone, "slop", "Ari");
    const person = (await s.accounts.personFor(phone))!;

    const exportStart = await staff(s, "adm-tok", "/privacy/requests", { phone, operation: "export", app: "slop", scope: "app", reason: REASON });
    expect(exportStart.body).toMatchObject({ ok: true, personId: person.id });
    clock.advance(MINUTE);
    const eraseStart = await staff(s, "adm-tok", "/privacy/requests", { phone, operation: "erase", app: "slop", reason: REASON });
    expect(eraseStart.body).toMatchObject({ ok: true, personId: person.id });
    const code = otp.codes.get(phone)!;

    // The newest code confirms only the erase it was sent for, not the older export.
    expect(await staff(s, "adm-tok", `/privacy/requests/${exportStart.body.requestId}/confirm`, { phone, personId: person.id, code, reason: REASON }))
      .toEqual({ status: 404, body: { ok: false, error: "request_unavailable" } });
    expect(await s.accounts.personFor(phone)).toMatchObject({ id: person.id });
    expect(await staff(s, "adm-tok", `/privacy/requests/${eraseStart.body.requestId}/confirm`, { phone, personId: person.id, code, reason: REASON }))
      .toEqual({ status: 200, body: { ok: true, outcome: "erased", personId: person.id, phone: maskPhone(phone) } });
  }, T);

  test("same-timestamp support requests leave exactly one confirmable (id tie-break)", async () => {
    await fresh();
    const clock = new SimClock(START);
    const { s, otp } = service(clock);
    const phone = newPhone();
    await joinByText(s, clock, phone, "slop", "Ari");
    const person = (await s.accounts.personFor(phone))!;

    // No clock advance: both requests share a created_at timestamp.
    const exportStart = await staff(s, "adm-tok", "/privacy/requests", { phone, operation: "export", app: "slop", scope: "app", reason: REASON });
    const eraseStart = await staff(s, "adm-tok", "/privacy/requests", { phone, operation: "erase", app: "slop", reason: REASON });
    const code = otp.codes.get(phone)!;
    const pair = [
      { id: exportStart.body.requestId as string, outcome: "exported" },
      { id: eraseStart.body.requestId as string, outcome: "erased" },
    ].sort((a, b) => (a.id < b.id ? -1 : 1));
    const [loser, winner] = pair;

    expect(await staff(s, "adm-tok", `/privacy/requests/${loser.id}/confirm`, { phone, personId: person.id, code, reason: REASON }))
      .toEqual({ status: 404, body: { ok: false, error: "request_unavailable" } });
    const confirmed = await staff(s, "adm-tok", `/privacy/requests/${winner.id}/confirm`, { phone, personId: person.id, code, reason: REASON });
    expect(confirmed.status).toBe(200);
    expect(confirmed.body).toMatchObject({ ok: true, outcome: winner.outcome });
  }, T);

  test("a newer support request in a different app does not block confirming this app latest request", async () => {
    await fresh();
    const clock = new SimClock(START);
    const { s, otp } = service(clock);
    const phone = newPhone();
    await joinByText(s, clock, phone, "slop", "Ari");
    const person = (await s.accounts.personFor(phone))!;
    const exportStart = await staff(s, "adm-tok", "/privacy/requests", { phone, operation: "export", app: "slop", scope: "app", reason: REASON });
    expect(exportStart.body).toMatchObject({ ok: true, personId: person.id });
    const code = otp.codes.get(phone)!;
    // A newer request for the same number under a different app must not supersede this one:
    // the OTP challenge is per app+number.
    await sql`insert into platform.privacy_requests (id, operation, app_id, scope, phone_hash, person_id, requested_by, created_at)
      values (gen_random_uuid(), 'erase', 'friends', 'app', ${s.accounts.phoneHash(phone)}, ${person.id}::uuid, 'staff:adm', ${new Date(clock.now() + MINUTE)})`;
    expect(await staff(s, "adm-tok", `/privacy/requests/${exportStart.body.requestId}/confirm`, { phone, personId: person.id, code, reason: REASON }))
      .toMatchObject({ status: 200, body: { ok: true, outcome: "exported" } });
  }, T);

  test("encrypted backup and restore CLIs keep post-backup erasure, STOP, leave and ban at backend start", async () => {
    await fresh();
    const clock = new SimClock(START);
    const { s } = service(clock);
    const erasing = newPhone(), stopping = newPhone(), leaving = newPhone(), banning = newPhone(), rejoining = newPhone(), late = newPhone();
    for (const [phone, name] of [[erasing, "Cy"], [stopping, "Di"], [leaving, "Ed"], [banning, "Flo"], [rejoining, "Ida"]] as const) await joinByText(s, clock, phone, "love", name);
    await joinByText(s, clock, leaving, "friendship", "Ed");
    const erased = (await s.accounts.personFor(erasing))!, left = (await s.accounts.personFor(leaving))!, banned = (await s.accounts.personFor(banning))!;
    const stopped = (await s.accounts.personFor(stopping))!, rejoined = (await s.accounts.personFor(rejoining))!;
    await sql`insert into oauth.clients (id, redirect_uris, auth_method, app_id, surface, kind, created_at)
      values ('client_privacy', '{https://client.example/callback}', 'none', 'love', 'full', 'dcr', ${new Date(clock.now())})`;
    await sql`insert into oauth.grants (id, client_id, app_id, phone_key, person_id, scopes, resource, created_at, expires_at)
      values ('grant_privacy', 'client_privacy', 'love', ${s.accounts.phoneHash(erasing)}, ${erased.id}, '{membership:read}', 'https://slop.date/mcp',
        ${new Date(clock.now())}, ${new Date(clock.now() + 30 * 24 * 60 * MINUTE)})`;
    const [stopMember] = await sql`select id from network.members where app_id = 'love' and person_id = ${stopped.id}::uuid` as { id: string }[];

    await sql`insert into platform.pending_texts (phone_hash, kind, app_id, name, at) values (${s.accounts.phoneHash(banning)}, 'share', 'friendship', 'Flo', ${new Date(clock.now())})`;
    for (const [id, status] of [["restore_text_sent", "pending"], ["restore_text_gone", "pending"], ["restore_text_waiting", "pending"],
      ["restore_text_parked", "parked_leak_review"], ["restore_text_released", "parked_leak_review"], ["restore_text_doubt", "send_unknown"]] as const) {
      await sql`insert into platform.outbound (id, app_id, member_id, line, to_address, kind, body, fingerprint, time_zone, status, next_attempt_at, created_at, updated_at)
        values (${id}, 'love', null, '+12125550190', ${newPhone()}, 'transactional', 'restore fixture', ${`fixture-${id}`}, 'UTC', ${status},
          ${new Date(clock.now() + 60 * MINUTE)}, ${new Date(clock.now())}, ${new Date(clock.now())})`;
    }
    expect(await liveMembers(sql, erased.id)).toEqual([{ app_id: "love", account_status: "active" }]);
    expect(await s.accounts.optedIn("love", stopping)).toBe(true);
    expect(await s.accounts.banned(banning)).toBe(false);

    const bucket = await fakeBucket("ntwrk-backups-replay");
    const storage = {
      ...bucket.env,
      PLATFORM_ENV: "staging",
      BACKUP_PREFIX: "postgres/core31",
      BACKUP_ENCRYPTION_KEY: "synthetic-backup-encryption-key-for-privacy-replay",
    };
    try {
      const uploaded = await backupCli("backup", [], { ...storage, BACKUP_DATABASE_URL: TEST_PG_URL });
      expect(uploaded.code, uploaded.logs).toBe(0);
      const dump = uploaded.lines.find(line => line.msg === "dump");
      expect(dump).toMatchObject({ tables: expect.any(Number), rows: expect.any(Number) });
      const upload = uploaded.lines.find(line => line.msg === "backup uploaded");
      expect(upload).toMatchObject({ prefix: expect.stringMatching(/^postgres\/core31\/[^/]+$/), files: 3, encrypted: true });
      const prefix = String(upload?.prefix);
      expect([...bucket.objects.keys()]).toEqual([
        `${prefix}/db.dump.enc`, `${prefix}/roles.sql.enc`, `${prefix}/manifest.json`,
      ]);
      const encryptedDump = bucket.objects.get(`${prefix}/db.dump.enc`);
      const encryptedRoles = bucket.objects.get(`${prefix}/roles.sql.enc`);
      for (const encrypted of [encryptedDump, encryptedRoles]) {
        expect(Buffer.from(encrypted ?? []).subarray(0, 8).toString()).toBe("NTBKENC1");
      }
      await sql`update platform.outbound set status = 'sent', attempts = 1, sent_at = ${new Date(clock.now())}, updated_at = ${new Date(clock.now())},
        provider_message_id = 'restore_fixture_provider_id' where id = 'restore_text_sent'`;
      await sql`delete from platform.outbound where id = 'restore_text_gone'`;
      await sql`update platform.outbound set status = 'sent', attempts = 1, sent_at = ${new Date(clock.now())}, updated_at = ${new Date(clock.now())},
        provider_message_id = 'restore_fixture_released_id', leak_released_by = 'staff:adm' where id = 'restore_text_released'`;
      await sql`update platform.outbound set status = 'sent', updated_at = ${new Date(clock.now())},
        provider_message_id = 'restore_fixture_doubt_id' where id = 'restore_text_doubt'`;

      expect(await s.accounts.deleteAll({ e164: erasing, personId: erased.id })).toBe(true);
      expect(await s.accounts.deleteAll({ e164: rejoining, personId: rejoined.id })).toBe(true);
      await joinByText(s, clock, rejoining, "friendship", "Ida");
      expect(await s.accounts.personFor(rejoining)).toMatchObject({ id: rejoined.id });
      await joinByText(s, clock, late, "love", "Jo");
      const latePerson = (await s.accounts.personFor(late))!;
      await sql`insert into platform.bans (id, scope, person_id, phone_hash, reason, banned_by, at)
        values ('ban_late_person', 'person', ${latePerson.id}::uuid, null, 'confirmed by staff', 'staff:adm', ${new Date(clock.now())})`;
      await text(s, clock, stopping, "STOP");
      expect(await s.accounts.optedIn("love", stopping)).toBe(false);
      expect(await s.accounts.leave(s.apps.friendship, { e164: leaving, personId: left.id })).toBe(true);
      const [bannedMember] = await sql`select id from network.members where app_id = 'love' and person_id = ${banned.id}::uuid` as { id: string }[];
      expect((await staff(s, "saf-tok", "/apps/love/safety/ban", { memberId: bannedMember!.id, by: "person", note: "confirmed by staff" })).body).toEqual({ ok: true });
      await s.close();

      const env = { ...storage, RESTORE_DATABASE_URL: ADMIN_URL, RESTORE_SOURCE_DATABASE_URL: TEST_PG_URL };
      const args = ["--r2", "latest", "--db", RESTORED, "--keep-privileges"];
      const noReplay = await backupCli("restore", args, env);
      expect(noReplay).toMatchObject({ code: 1, lines: expect.arrayContaining([
        expect.objectContaining({ msg: "restore failed", error: expect.stringContaining("a recovery needs --replay") }),
      ]) });
      const wrongKey = await backupCli("restore", [...args, "--replay"], {
        ...env, BACKUP_ENCRYPTION_KEY: "synthetic-wrong-backup-encryption-key-for-privacy-replay",
      });
      expect(wrongKey).toMatchObject({ code: 1, lines: expect.arrayContaining([
        expect.objectContaining({ msg: "restore failed", error: expect.stringContaining("is not the key this backup was made with") }),
      ]) });
      expect(await sql`select datname from pg_database where datname = ${RESTORED}`).toEqual([]);

      const restored = await backupCli("restore", [...args, "--replay"], env);
      expect(restored.code, restored.logs).toBe(0);
      expect(restored.lines).toContainEqual(expect.objectContaining({ msg: "downloaded", prefix }));
      expect(restored.lines).toContainEqual(expect.objectContaining({
        msg: "restore checked", db: RESTORED, tables: dump?.tables, rows: dump?.rows, mismatches: 0,
        privacyReplay: expect.objectContaining({ erasures: 2, leaves: 1, stops: 2, bans: 2, textsEnded: 1 }),
      }));

      const lost = await backupCli("restore", ["--r2", "latest", "--db", RESTORED_LOST, "--keep-privileges", "--source-lost"], env);
      expect(lost.code, lost.logs).toBe(0);
      expect(lost.lines).toContainEqual(expect.objectContaining({
        msg: "restore checked", db: RESTORED_LOST, mismatches: 0,
        restoredTexts: expect.objectContaining({ textsEnded: 5 }),
      }));
      const lostSql = new SQL({ url: urlOf(RESTORED_LOST), max: 1 });
      try {
        expect(await lostSql`select id, status from platform.outbound where id like 'restore_text_%' order by id`).toEqual([
          { id: "restore_text_doubt", status: "send_unknown" }, { id: "restore_text_gone", status: "expired" }, { id: "restore_text_parked", status: "expired" },
          { id: "restore_text_released", status: "expired" }, { id: "restore_text_sent", status: "expired" }, { id: "restore_text_waiting", status: "expired" },
        ]);
      } finally { await lostSql.close(); }
    } finally { await bucket.stop(); }

    const { s: back } = service(clock, urlOf(RESTORED));
    const restoredSql = new SQL({ url: urlOf(RESTORED), max: 1 });
    let mcp: Awaited<ReturnType<typeof createServiceMcp>>;
    try {
      expect(await back.accounts.optedIn("love", stopping)).toBe(false);
      expect(await back.people.isSuppressed(back.accounts.phoneHash(erasing))).toBe(true);
      expect(await back.accounts.banned(banning)).toBe(true);
      expect(await back.accounts.banned(late)).toBe(true);
      expect(await restoredSql`select count(*)::int as n from platform.pending_texts where phone_hash = ${back.accounts.phoneHash(banning)}`).toEqual([{ n: 0 }]);
      expect(await restoredSql`select id, status, provider_message_id, to_address is null as address_dropped from platform.outbound
        where id like 'restore_text_%' order by id`).toEqual([
        { id: "restore_text_doubt", status: "sent", provider_message_id: "restore_fixture_doubt_id", address_dropped: false },
        { id: "restore_text_gone", status: "expired", provider_message_id: null, address_dropped: true },
        { id: "restore_text_parked", status: "parked_leak_review", provider_message_id: null, address_dropped: false },
        { id: "restore_text_released", status: "sent", provider_message_id: "restore_fixture_released_id", address_dropped: false },
        { id: "restore_text_sent", status: "sent", provider_message_id: "restore_fixture_provider_id", address_dropped: false },
        { id: "restore_text_waiting", status: "pending", provider_message_id: null, address_dropped: false },
      ]);

      await expect(back.start()).rejects.toThrow(/connector forget hooks/);
      expect(await restoredSql`select count(*)::int as n from oauth.grants where person_id = ${erased.id}`).toEqual([{ n: 1 }]);
      mcp = await createServiceMcp(back, { env: { PLATFORM_ENV: "dev" }, databaseUrl: urlOf(RESTORED), migrate: false, log: () => {} });
      await back.start();
      expect(await restoredSql`select count(*)::int as n from oauth.grants where person_id = ${erased.id}`).toEqual([{ n: 0 }]);
      expect(await restoredSql`select kind, app_id, outcome, replayed_at is not null as done, claimed_until from platform.privacy_replay
        order by case kind when 'erase' then 0 when 'leave' then 1 when 'stop' then 2 else 3 end, app_id`).toEqual([
        { kind: "erase", app_id: null, outcome: "applied", done: true, claimed_until: null },
        { kind: "erase", app_id: null, outcome: "applied", done: true, claimed_until: null },
        { kind: "leave", app_id: "friendship", outcome: "applied", done: true, claimed_until: null },
        { kind: "stop", app_id: "friendship", outcome: "already", done: true, claimed_until: null },
        { kind: "stop", app_id: "love", outcome: "applied", done: true, claimed_until: null },
        { kind: "ban", app_id: null, outcome: "applied", done: true, claimed_until: null },
      ]);
      expect(await restoredSql`select opted_out from network.members where app_id = 'love' and id = ${stopMember!.id}`).toEqual([{ opted_out: true }]);
      expect(await back.people.getMembership(stopped.id, "love")).toMatchObject({ state: "paused" });
      const love = back.runtimeFor("love")!;
      expect(await love.readState(n => n.eligible(stopMember!.id as never))).toBe(false);
      expect(await back.accounts.personFor(erasing)).toBeUndefined();
      expect(await liveMembers(restoredSql, erased.id)).toEqual([]);
      expect(await back.accounts.personFor(rejoining)).toBeUndefined();
      expect(await liveMembers(restoredSql, rejoined.id)).toEqual([]);
      expect(await back.people.getMembership(rejoined.id, "love")).toBeUndefined();
      expect(await back.accounts.optedIn("love", rejoining)).toBe(false);
      expect(await liveMembers(restoredSql, left.id)).toEqual([{ app_id: "love", account_status: "active" }]);
      expect(await back.people.getMembership(left.id, "friendship")).toMatchObject({ state: "removed" });
      expect(await liveMembers(restoredSql, banned.id)).toEqual([{ app_id: "love", account_status: "restricted" }]);
      expect(await back.accounts.optedIn("love", stopping)).toBe(false);
      expect((await staff(back, "adm-tok", "/privacy/replay", { reason: REASON })).body).toEqual({ ok: true, items: [] });
      const audit = (await back.audit.list({ actions: ["privacy_replay"], limit: 10 })).reverse().map(e => [e.actor, (e.detail as { phase: string }).phase]);
      expect(audit.slice(0, 2)).toEqual([["system:restore-replay", "requested"], ["system:restore-replay", "result"]]);

      const held = newPhone(), claimed = newPhone();
      await joinByText(back, clock, held, "love", "Gus");
      await joinByText(back, clock, claimed, "love", "Hal");
      const heldPerson = (await back.accounts.personFor(held))!, claimedPerson = (await back.accounts.personFor(claimed))!;
      await restoredSql`update platform.phone_identities set hold = 'recycled_number' where e164 = ${held}`;
      await restoredSql`insert into platform.privacy_replay (kind, person_id, queued_at) values ('erase', ${heldPerson.id}::uuid, ${new Date(clock.now())})`;
      await restoredSql`insert into platform.privacy_replay (kind, person_id, queued_at, claimed_until)
        values ('erase', ${claimedPerson.id}::uuid, ${new Date(clock.now())}, ${new Date(clock.now() + 60 * MINUTE)})`;
      expect((await staff(back, "adm-tok", "/privacy/replay", { reason: REASON })).body.items).toEqual([{ kind: "erase", outcome: "held", done: false }]);
      expect(await back.accounts.personFor(claimed)).toMatchObject({ id: claimedPerson.id });
      await restoredSql`update platform.phone_identities set hold = null where e164 = ${held}`;
      expect((await staff(back, "adm-tok", "/privacy/replay", { reason: REASON })).body.items).toEqual([{ kind: "erase", outcome: "applied", done: true }]);
      expect(await back.accounts.personFor(held)).toBeUndefined();
    } finally {
      if (mcp?.store instanceof PgOAuthStore) await mcp.store.close();
      await restoredSql.close();
    }
  }, T);

  test("restore replay leaves a partial erasure and its related stop open while applying an unrelated stop", async () => {
    // spec/databaseRestore.md, "The backend runs the queued replay at start, and each item by one runner until it holds"
    await fresh();
    const clock = new SimClock(START);
    const { s: source } = service(clock);
    const erasing = newPhone();
    const stopping = newPhone();
    await joinByText(source, clock, erasing, "love", "Rey");
    await joinByText(source, clock, erasing, "friendship", "Rey");
    await joinByText(source, clock, stopping, "love", "Ren");
    const erased = (await source.accounts.personFor(erasing))!;
    const stopped = (await source.accounts.personFor(stopping))!;
    const related = (await source.people.getMembership(erased.id, "friendship"))!;
    const unrelated = (await source.people.getMembership(stopped.id, "love"))!;
    expect(await liveMembers(sql, erased.id)).toHaveLength(2);

    const at = new Date(clock.now());
    await sql`insert into oauth.clients (id, redirect_uris, auth_method, app_id, surface, kind, created_at)
      values ('client_failed_replay', '{https://client.example/callback}', 'none', 'career', 'full', 'dcr', ${at})`;
    await sql`insert into oauth.grants (id, client_id, app_id, phone_key, person_id, scopes, resource, created_at, expires_at)
      values ('grant_failed_replay', 'client_failed_replay', 'career', ${source.accounts.phoneHash(erasing)},
        ${erased.id}::uuid, '{membership:read}', 'https://peon.biz/mcp', ${at}, ${new Date(clock.now() + 60 * MINUTE)})`;
    await source.people.suppress(source.accounts.phoneHash(erasing), "deleted", at.getTime());
    await source.accounts.recordConsent({ e164: erasing, app: "friendship", state: "opted_out", source: "restore", at: at.getTime() }, erased.id);
    await source.accounts.recordConsent({ e164: stopping, app: "love", state: "opted_out", source: "restore", at: at.getTime() }, stopped.id);
    await sql`insert into platform.privacy_replay (kind, person_id, app_id, member_id, queued_at) values
      ('erase', ${erased.id}::uuid, null, null, ${at}),
      ('stop', ${erased.id}::uuid, 'friendship', ${related.memberId}, ${at}),
      ('stop', ${stopped.id}::uuid, 'love', ${unrelated.memberId}, ${at})`;
    await source.close();

    const { s: restored } = service(clock);
    let cleanupUnavailable = true;
    let pauseCleanup: (() => Promise<void>) | undefined;
    restored.onEraseAccount(async personId => {
      if (personId !== erased.id) return;
      const pause = pauseCleanup;
      pauseCleanup = undefined;
      await pause?.();
      if (cleanupUnavailable) throw new Error("Synthetic connector cleanup unavailable");
    });
    const mcp = await createServiceMcp(restored, {
      env: { PLATFORM_ENV: "dev" }, databaseUrl: TEST_PG_URL, migrate: false, log: () => {},
    });
    const replayRows = () => sql`select kind, app_id, outcome, claimed_until is not null as claimed, replayed_at is not null as done
      from platform.privacy_replay order by id`;
    const remainingGrants = () => sql`select app_id from oauth.grants where person_id = ${erased.id}`;
    try {
      const startup = await restored.start().then(
        () => "started",
        error => error instanceof Error ? error.message : String(error),
      );
      expect(await liveMembers(sql, erased.id)).toEqual([]);
      expect(await restored.accounts.personFor(erasing)).toMatchObject({ id: erased.id });
      expect(await remainingGrants()).toEqual([{ app_id: "career" }]);
      expect(await restored.people.isSuppressed(restored.accounts.phoneHash(erasing))).toBe(true);
      expect(await restored.accounts.optedIn("love", stopping)).toBe(false);
      expect({
        startup,
        rows: await replayRows(),
        related: (await restored.people.getMembership(erased.id, "friendship"))?.state,
        unrelated: (await restored.people.getMembership(stopped.id, "love"))?.state,
      }).toEqual({
        startup: "refusing to start: privacy replay has unresolved operation failures or claims",
        rows: [
          { kind: "erase", app_id: null, outcome: "refused:operation_failed", claimed: false, done: false },
          { kind: "stop", app_id: "friendship", outcome: null, claimed: false, done: false },
          { kind: "stop", app_id: "love", outcome: "applied", claimed: false, done: true },
        ],
        related: "active",
        unrelated: "paused",
      });
      const audit = await restored.audit.list({ actions: ["privacy_replay"], limit: 10 });
      expect(audit).toContainEqual(expect.objectContaining({
        actor: "system:restore-replay", ok: false, detail: expect.objectContaining({ phase: "result", open: 2, blocking: true }),
      }));

      await sql`update platform.phone_identities set hold = 'recycled_number' where e164 = ${erasing}`;
      await expect(restored.start()).rejects.toThrow("privacy replay has unresolved operation failures or claims");
      expect(await remainingGrants()).toEqual([{ app_id: "career" }]);
      expect((await replayRows())[0]).toMatchObject({ outcome: "refused:operation_failed", claimed: false, done: false });
      await sql`update platform.phone_identities set hold = null where e164 = ${erasing}`;

      cleanupUnavailable = false;
      const replay = () => staff(restored, "adm-tok", "/privacy/replay", { reason: REASON });
      let enteredCleanup = () => {};
      let finishCleanup = () => {};
      const entered = new Promise<void>(resolve => { enteredCleanup = resolve; });
      const release = new Promise<void>(resolve => { finishCleanup = resolve; });
      pauseCleanup = () => {
        enteredCleanup();
        return release;
      };
      const inFlight = replay();
      let expiredRun: Awaited<typeof inFlight>;
      try {
        await Promise.race([entered, inFlight.then(() => { throw new Error("Replay finished without claiming the erasure"); })]);
        await expect(restored.start()).rejects.toThrow("privacy replay has unresolved operation failures or claims");
        expect(await remainingGrants()).toEqual([{ app_id: "career" }]);
        expect((await replay()).body).toEqual({ ok: true, items: [] });
        expect((await restored.people.getMembership(erased.id, "friendship"))?.state).toBe("active");
        clock.advance(10 * MINUTE);
        expect((await replay()).body).toEqual({
          ok: true, items: [{ kind: "erase", outcome: "applied", done: true }, { kind: "stop", outcome: "already", done: true }],
        });
      } finally {
        finishCleanup();
        expiredRun = await inFlight;
      }
      expect(expiredRun.body).toEqual({ ok: true, items: [] });
      expect(await restored.accounts.personFor(erasing)).toBeUndefined();
      expect(await remainingGrants()).toEqual([]);
      expect(await restored.people.isSuppressed(restored.accounts.phoneHash(erasing))).toBe(true);
      expect(await sql`select person_id::text from platform.erasure_ledger where person_id = ${erased.id}::uuid`).toEqual([{ person_id: erased.id }]);
      expect(await replayRows()).toEqual([
        { kind: "erase", app_id: null, outcome: "applied", claimed: false, done: true },
        { kind: "stop", app_id: "friendship", outcome: "already", claimed: false, done: true },
        { kind: "stop", app_id: "love", outcome: "applied", claimed: false, done: true },
      ]);
      expect((await replay()).body).toEqual({ ok: true, items: [] });

      await sql`update platform.phone_identities set hold = 'recycled_number' where e164 = ${stopping}`;
      await sql`insert into platform.privacy_replay (kind, person_id, queued_at)
        values ('erase', ${stopped.id}::uuid, ${new Date(clock.now())})`;
      await expect(restored.start()).resolves.toBeUndefined();
      expect(await replayRows()).toContainEqual({ kind: "erase", app_id: null, outcome: "held", claimed: false, done: false });
    } finally {
      if (mcp?.store instanceof PgOAuthStore) await mcp.store.close();
    }
  }, T);

  test("startup stays blocked if a peer claim expires after the runner skips it", async () => {
    // spec/databaseRestore.md, "The backend runs the queued replay at start, and each item by one runner until it holds"
    await fresh();
    const clock = new SimClock(START);
    const { s: source } = service(clock);
    const claimedPhone = newPhone(), independentPhone = newPhone();
    await joinByText(source, clock, claimedPhone, "love", "Kai");
    await joinByText(source, clock, independentPhone, "love", "Gia");
    const claimed = (await source.accounts.personFor(claimedPhone))!;
    const independent = (await source.accounts.personFor(independentPhone))!;
    const at = new Date(clock.now()), lease = new Date(clock.now() + MINUTE);
    await sql`insert into platform.privacy_replay (kind, person_id, queued_at, claimed_until) values
      ('erase', ${claimed.id}::uuid, ${at}, ${lease}),
      ('erase', ${independent.id}::uuid, ${at}, null)`;
    await source.close();

    const { s: restored } = service(clock);
    restored.onEraseAccount(personId => { if (personId === independent.id) clock.advance(MINUTE); });
    const mcp = await createServiceMcp(restored, {
      env: { PLATFORM_ENV: "dev" }, databaseUrl: TEST_PG_URL, migrate: false, log: () => {},
    });
    try {
      const startup = await restored.start().then(() => "ready", (error: Error) => error.message);
      expect(clock.now()).toBe(lease.getTime());
      expect(await restored.accounts.personFor(independentPhone)).toBeUndefined();
      expect(await restored.accounts.personFor(claimedPhone)).toMatchObject({ id: claimed.id });
      expect(await sql`select outcome, claimed_until from platform.privacy_replay where person_id = ${claimed.id}::uuid`)
        .toEqual([{ outcome: null, claimed_until: lease }]);
      expect(startup).toBe("refusing to start: privacy replay has unresolved operation failures or claims");

      await expect(restored.start()).resolves.toBeUndefined();
      expect(await restored.accounts.personFor(claimedPhone)).toBeUndefined();
      expect(await sql`select count(*)::int as n from platform.privacy_replay where replayed_at is null`).toEqual([{ n: 0 }]);
    } finally {
      if (mcp?.store instanceof PgOAuthStore) await mcp.store.close();
    }
  }, T);

  test("the deployed backend entry registers the connector hooks before the start-up replay removes a restored grant", async () => {
    await fresh();
    const clock = new SimClock(START);
    const { s } = service(clock);
    const erasing = newPhone();
    await joinByText(s, clock, erasing, "love", "Kai");
    const erased = (await s.accounts.personFor(erasing))!;
    await sql`insert into oauth.clients (id, redirect_uris, auth_method, app_id, surface, kind, created_at)
      values ('client_boot', '{https://client.example/callback}', 'none', 'love', 'full', 'dcr', ${new Date(clock.now())})`;
    await sql`insert into oauth.grants (id, client_id, app_id, phone_key, person_id, scopes, resource, created_at, expires_at)
      values ('grant_boot', 'client_boot', 'love', ${s.accounts.phoneHash(erasing)}, ${erased.id}, '{membership:read}', 'https://slop.date/mcp',
        ${new Date(clock.now())}, ${new Date(clock.now() + 30 * 24 * 60 * MINUTE)})`;
    const dir = await mkdtemp(join(tmpdir(), "privacy-boot-"));
    try {
      await backup({ url: TEST_PG_URL, outDir: dir, roles: false });
      expect(await s.accounts.deleteAll({ e164: erasing, personId: erased.id })).toBe(true);
      await s.close();
      const restored = await restore({ serverUrl: ADMIN_URL, db: BOOTED, dir, keepPrivileges: true, replayFrom: TEST_PG_URL });
      expect(restored.privacy).toMatchObject({ erasures: 1 });
    } finally { await rm(dir, { recursive: true, force: true }); }

    const owner = new SQL({ url: urlOf(BOOTED), max: 1 });
    try {
      await owner.unsafe(`drop role if exists ${BOOT_ROLE}`).catch(() => {});
      await owner.unsafe(`create role ${BOOT_ROLE} login nosuperuser nobypassrls`);
      await owner.unsafe(`grant network_service to ${BOOT_ROLE}`);
      await owner.unsafe(`grant connect on database ${BOOTED} to ${BOOT_ROLE}`);
      await owner.unsafe(`drop role if exists ${BOOT_ROLE}_events`).catch(() => {});
      await owner.unsafe(`create role ${BOOT_ROLE}_events login nosuperuser nobypassrls`);
      await owner.unsafe(`grant network_public_event_ingest to ${BOOT_ROLE}_events`);
      await owner.unsafe(`grant connect on database ${BOOTED} to ${BOOT_ROLE}_events`);
      await owner`delete from network.public_event_imports`;
      await owner`insert into network.public_event_imports (source, checked_at) values ('nyc-parks', now())`;
      expect(await owner`select count(*)::int as n from oauth.grants where person_id = ${erased.id}`).toEqual([{ n: 1 }]);
    } finally { await owner.close(); }

    const login = (role: string) => Object.assign(new URL(urlOf(BOOTED)), { username: role }).toString();
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([k, v]) => v !== undefined && k !== "DATABASE_URL" && k !== "PORT" &&
      !/^(PLATFORM_|NETWORK_|BLOOIO_|OTP_|TWILIO_|TURNSTILE_|LEAK_|SERVICE_|MIGRAT|NTWRK_|ALERT_|BACKEND_|STAFF_|SURPLUS_|OPENAI_|JUDGE_|RECOMMENDER_|DEFAULT_LLM_)/.test(k))) as Record<string, string>;
    const env: Record<string, string> = {
      ...inherited, NODE_ENV: "", PLATFORM_ENV: "staging", PLATFORM_DB_ENVIRONMENT_INIT: "1", MIGRATE_ON_BOOT: "0",
      DATABASE_URL: login(BOOT_ROLE), MIGRATION_DATABASE_URL: urlOf(BOOTED), NETWORK_PUBLIC_EVENTS_DATABASE_URL: login(`${BOOT_ROLE}_events`),
      PORT: "0", BACKEND_STAFF: "off", TICK_MS: "3600000", BUILD_ID: "privacy-boot",
      PLATFORM_HASH_KEY: "h".repeat(40), PLATFORM_SESSION_SECRET: "e".repeat(40), LEAK_LABEL_KEY: "l".repeat(40), PLATFORM_PROXY_SECRET: "p".repeat(40),
      TURNSTILE_SECRET_KEY: "fixture", TURNSTILE_SITE_KEY: "fixture-site", OTP_PROVIDER: "twilio", TWILIO_ACCOUNT_SID: "ACfixture",
      TWILIO_AUTH_TOKEN: "fixture", TWILIO_VERIFY_SERVICE_SID: "VAfixture", SERVICE_TURN_SECRET: "t".repeat(40),
      NETWORK_SERVICE_TOKENS: `admin@*:${"a".repeat(40)}`, NETWORK_CHANNEL: "",
      SURPLUS_API_KEY: "synthetic-surplus-key", SURPLUS_BASE_URL: "http://127.0.0.1:9/v1", OPENAI_BASE_URL: "http://127.0.0.1:9/v1",
      PHOTO_STORAGE: "r2", R2_ENDPOINT: "http://127.0.0.1:9", R2_BUCKET: "fixture", R2_ACCESS_KEY_ID: "fixture", R2_SECRET_ACCESS_KEY: "fixture",
    };
    const proc = spawnProcess([process.execPath, "--import", "tsx", `${import.meta.dirname}/../../../apps/backend/server.ts`], { env, stdout: "pipe", stderr: "pipe" });
    let output = "";
    const decoder = new TextDecoder();
    const out = proc.stdout!.pipeTo(new WritableStream<Uint8Array>({
      write(chunk) { output += decoder.decode(chunk, { stream: true }); },
      close() { output += decoder.decode(); },
    }));
    const err = new Response(proc.stderr).text();
    let exited = false;
    const exit = proc.exited.finally(() => { exited = true; });
    const check = new SQL({ url: urlOf(BOOTED), max: 1 });
    try {
      let healthy = false;
      for (let i = 0; i < 900 && !healthy && !exited; i++) {
        await sleep(100);
        const port = /"msg":"listening".*"port":"public","url":"http:\/\/0\.0\.0\.0:(\d+)"/.exec(output)?.[1];
        if (port) healthy = await fetch(`http://127.0.0.1:${port}/healthz`).then(r => r.status === 200, () => false);
      }
      if (!healthy) {
        proc.kill("SIGKILL");
        await out;
        throw new Error(`the backend did not become healthy:\n${output.split("\n").slice(-8).join("\n")}\n${await err}`);
      }
      expect(await check`select count(*)::int as n from oauth.grants where person_id = ${erased.id}`).toEqual([{ n: 0 }]);
      expect(await check`select kind, outcome, replayed_at is not null as done from platform.privacy_replay where kind = 'erase'`).toEqual([{ kind: "erase", outcome: "applied", done: true }]);
    } finally {
      proc.kill("SIGTERM");
      await check.close();
    }
    expect(await exit).toBe(0);
    await out;
    expect(output).toMatch(/"msg":"mcp".*"enabled":true/);
  }, T);
});
