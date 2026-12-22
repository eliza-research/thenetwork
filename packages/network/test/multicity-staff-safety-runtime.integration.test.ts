// Multi-city staff safety runtime resolution & cross-app verify() cleanup (Postgres).
// Observatory sends ?app=<app> (or /apps/<app>/...) without ?city=<city>, so HTTP calls
// land on the app's default NYC runtime even when the target member/report/case lives on SF.
import { afterAll, afterEach, describe, expect, test } from "vitest";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MINUTE, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { signBlooioPayload } from "../../blooio/src/blooio/webhook.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { APPS, type AppId } from "../../platform/src/apps.ts";
import { LocalDiskPhotoStorage, PHOTO_CONSENT, type PhotoRater } from "../../platform/src/photos.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService, WEBHOOK_PATH, type ServiceOptions } from "../service/service.ts";
import { START } from "./mini.ts";

const T = 300_000;
const SECRET = "whsec_multicity_safety";
const NETS = [
  { id: "love:nyc" },
  { id: "love:sf" },
  { id: "friendship:nyc" },
  { id: "friendship:sf" },
];

let phoneSeq = 0;
const newPhone = () => `+141555501${String(++phoneSeq).padStart(2, "0")}`;

const dirs: string[] = [];
const open: NetworkService[] = [];
let dbUrl = "";
let sql: SQL | undefined;

function jpeg(): Uint8Array {
  const seg = (m: number, p: Uint8Array) => Uint8Array.from([0xff, m, (p.length + 2) >> 8, (p.length + 2) & 0xff, ...p]);
  const enc = (x: string) => new TextEncoder().encode(x);
  return Uint8Array.from([0xff, 0xd8, ...seg(0xe1, enc("Exif\0\0GPSLatitude 37.77")), ...seg(0xda, new Uint8Array(6)), ...enc("SCAN"), 0xff, 0xd9]);
}

async function createService(clock: SimClock, more: Partial<ServiceOptions> = {}): Promise<NetworkService> {
  const s = new NetworkService({
    url: dbUrl,
    clock,
    instance: "multicity-safety",
    log: () => {},
    env: { PLATFORM_ENV: "dev" },
    networks: NETS,
    tokens: "admin:adm-tok,safety:saf-tok,safety@friendship:friendship-saf-tok,safety@love:love-saf-tok,reviewer@friendship:friendship-rev-tok",
    webhookSecret: SECRET,
    webhookSecrets: { love: SECRET, friendship: SECRET },
    network: { seed: 1 },
    publicApi: {
      otp: { name: "fake", send: async () => ({ code: "123456" }) },
      minStartMs: 0,
      minVerifyMs: 0,
    },
    photoStorage: null,
    adapter: () => new DryRunAdapter(() => {}),
    ...more,
  });
  open.push(s);
  await s.start();
  expect(s.runtimeFor("love")?.id).toBe("love:nyc");
  expect(s.runtimeFor("friendship")?.id).toBe("friendship:nyc");
  return s;
}

let evt = 0;
async function text(s: NetworkService, clock: SimClock, from: string, body: string, app: AppId): Promise<string> {
  const n = ++evt;
  const raw = JSON.stringify({
    id: `evt_mc_${n}`,
    type: "message.received",
    api_version: "2026-10-01",
    created_at: clock.now(),
    organization_id: "org_test",
    data: { message_id: `msg_mc_${n}`, sender: from, chat_id: from, text: body, protocol: "imessage" },
  });
  const res = await s.fetch(new Request(`http://127.0.0.1${WEBHOOK_PATH}/${app}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-blooio-signature": signBlooioPayload(SECRET, raw, Math.floor(clock.now() / 1000)),
    },
    body: raw,
  }));
  expect(res.status).toBe(200);
  clock.advance(MINUTE);
  return ((await res.json()) as { result: string }).result;
}

function staff(
  s: NetworkService,
  token: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return s.fetch(new Request(`http://127.0.0.1:4848${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }));
}

async function joinSf(
  s: NetworkService,
  app: AppId,
  phone: string,
  firstName: string,
  age: number,
): Promise<{ memberId: string; personId: string }> {
  const existing = await s.accounts.personFor(phone);
  const res = await s.accounts.join(APPS[app], { e164: phone, personId: existing?.id ?? null }, {
    firstName,
    age,
    homeCity: "sf",
    consent: { sms: true, version: APPS[app].consent.version },
  });
  expect(res.ok).toBe(true);
  if (!res.ok) throw new Error(`joinSf(${app}, ${firstName}) failed: ${res.error}`);
  const person = (await s.accounts.personFor(phone))!;
  expect(await s.runtimeOfMember(app, res.membership.memberId)).toBe(s.runtimeFor(app, "sf"));
  return { memberId: res.membership.memberId, personId: person.id };
}

describe.skipIf(!pgAvailable)("multi-city staff safety runtime resolution (Postgres)", () => {
  afterEach(async () => {
    for (const s of open.splice(0)) await s.close().catch(() => {});
  });

  afterAll(async () => {
    for (const s of open.splice(0)) await s.close().catch(() => {});
    await sql?.close();
    if (dbUrl) await dropDb(dbUrl).catch(() => {});
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  async function fresh(): Promise<SQL> {
    await sql?.close();
    dbUrl = await migratedDb("multicity_staff_safety");
    sql = new SQL({ url: dbUrl, max: 2 });
    phoneSeq = 10;
    return sql;
  }

  test("1. staffPhotos resolves SF runtime without ?city=sf and returns SF member photos", async () => {
    const db = await fresh();
    const dir = mkdtempSync(join(tmpdir(), "mc-staff-photos-"));
    dirs.push(dir);
    const clock = new SimClock(START);
    const s = await createService(clock, {
      photoStorage: new LocalDiskPhotoStorage(dir),
      photoBaseUrl: "https://slop.date",
    });

    const anaPhone = newPhone();
    const benPhone = newPhone();
    await joinSf(s, "love", anaPhone, "Ana", 30);
    const ben = await joinSf(s, "love", benPhone, "Ben", 32);

    const uploaded = await s.photos.upload(ben.personId, "love", jpeg(), PHOTO_CONSENT.version);
    expect(uploaded.ok).toBe(true);

    // Without an open report/case on love:sf, staffPhotos is still refused.
    const before = await staff(s, "saf-tok", "GET", `/apps/love/members/${ben.memberId}/photos`, undefined, {
      "x-network-reason": "checking before any report",
    });
    expect(before.status).toBe(403);
    expect(await before.json()).toEqual({ ok: false, reason: "no_report" });

    // File report on love:sf (NYC runtime remains empty).
    expect(await text(s, clock, anaPhone, "report Ben, he was rude and kept texting me", "love")).toBe("handled");
    expect(await s.runtimeFor("love", "nyc")!.readState(n => n.safetyReports())).toEqual([]);
    const sfReports = await s.runtimeFor("love", "sf")!.readState(n => n.safetyReports());
    expect(sfReports).toHaveLength(1);
    expect(sfReports[0]).toMatchObject({ subjectId: ben.memberId, status: "open" });

    // Call /apps/love/members/:id/photos WITHOUT ?city=sf -> resolves to love:sf and returns photos.
    const res = await staff(s, "saf-tok", "GET", `/apps/love/members/${ben.memberId}/photos`, undefined, {
      "x-network-reason": "reviewing sf safety report",
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; photos: { id: string; url: string; expiresAt: number }[] };
    expect(body.ok).toBe(true);
    expect(body.photos).toHaveLength(1);
    expect(body.photos[0]!.url).toMatch(/^https:\/\/slop\.date\/api\/photos\/view\//);

    const audit = (await db`select detail->>'reportId' as report_id from network.staff_audit
      where action = 'read_photos' and target_id = ${ben.memberId} and detail->>'phase' = 'requested'`) as { report_id: string | null }[];
    expect(audit).toEqual([{ report_id: sfReports[0]!.id }]);
  }, T);

  test("2. reportOlderThanStated resolves SF runtime without ?city=sf", async () => {
    const db = await fresh();
    const clock = new SimClock(START);
    const s = await createService(clock);

    const caseyPhone = newPhone();
    const casey = await joinSf(s, "friendship", caseyPhone, "Casey", 20);

    expect(await s.runtimeFor("friendship", "nyc")!.readState(n => n.memberList().some(m => m.id === casey.memberId))).toBe(false);
    expect(await s.runtimeFor("friendship", "sf")!.readState(n => n.memberList().some(m => m.id === casey.memberId))).toBe(true);

    // Call /apps/friendship/safety/older-than-stated WITHOUT ?city=sf.
    const res = await staff(s, "saf-tok", "POST", "/apps/friendship/safety/older-than-stated", {
      memberId: casey.memberId,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });

    expect(await s.runtimeFor("friendship", "nyc")!.readState(n => n.safetyReports())).toEqual([]);
    const sfReports = await s.runtimeFor("friendship", "sf")!.readState(n => n.safetyReports());
    expect(sfReports).toEqual([expect.objectContaining({ subjectId: casey.memberId, kind: "older_than_stated" })]);

    const audit = (await db`select detail->>'network' as network, detail->>'phase' as phase, ok from network.staff_audit
      where action = 'safety' and detail->>'safety' = 'older_than_stated' order by id`) as { network: string; phase: string; ok: boolean }[];
    expect(audit).toEqual([
      { network: "friendship:sf", phase: "requested", ok: true },
      { network: "friendship:sf", phase: "result", ok: true },
    ]);
  }, T);

  test("3. clearMinor by a single-app friendship-only reviewer resolves SF runtime without ?city=sf", async () => {
    const db = await fresh();
    const clock = new SimClock(START);
    const s = await createService(clock);

    const gilPhone = newPhone();
    const halPhone = newPhone();
    await joinSf(s, "friendship", gilPhone, "Gil", 31);
    const hal = await joinSf(s, "friendship", halPhone, "Hal", 34);

    expect(await text(s, clock, gilPhone, "report Hal, he's only 15", "friendship")).toBe("handled");
    expect(await s.runtimeFor("friendship", "nyc")!.readState(n => n.safetyReports())).toEqual([]);
    const beforeReports = await s.runtimeFor("friendship", "sf")!.readState(n => n.safetyReports());
    expect(beforeReports).toEqual([expect.objectContaining({ subjectId: hal.memberId, kind: "minor", status: "open" })]);
    expect(await db`select person_id::text from platform.person_minor_signals`).toEqual([{ person_id: hal.personId }]);

    // Single-app friendship-only safety reviewer calls /apps/friendship/safety/clear-minor WITHOUT ?city=sf.
    const res = await staff(s, "friendship-saf-tok", "POST", "/apps/friendship/safety/clear-minor", {
      memberId: hal.memberId,
      note: "verified adult record on friendship sf",
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      reach: "app",
      apps: [{ app: "friendship", result: "cleared" }],
    });

    const afterReports = await s.runtimeFor("friendship", "sf")!.readState(n => n.safetyReports());
    expect(afterReports).toEqual([expect.objectContaining({ subjectId: hal.memberId, kind: "minor", status: "dismissed" })]);
    expect(await s.runtimeFor("friendship", "sf")!.readState(n => n.minorClearedAt(hal.memberId))).toEqual(expect.any(Number));
    // All live runtimes of Hal cleared the minor signal, so the person-level minor signal row is deleted.
    expect(await db`select person_id from platform.person_minor_signals`).toEqual([]);
  }, T);

  test("4. dismissReport and closeCase find and resolve SF report and case without ?city=sf", async () => {
    await fresh();
    const clock = new SimClock(START);
    const s = await createService(clock);

    const cyPhone = newPhone();
    const diPhone = newPhone();
    await joinSf(s, "love", cyPhone, "Cy", 36);
    const di = await joinSf(s, "love", diPhone, "Di", 35);

    expect(await text(s, clock, cyPhone, "report Di, she was rude and kept texting me", "love")).toBe("handled");
    expect(await s.runtimeFor("love", "nyc")!.readState(n => n.safetyReports())).toEqual([]);
    expect(await s.runtimeFor("love", "nyc")!.readState(n => n.safetyCases())).toEqual([]);

    const reportsRes = await staff(s, "saf-tok", "GET", "/apps/love/safety/reports");
    expect(reportsRes.status).toBe(200);
    const listed = ((await reportsRes.json()) as { reports: { id: string; subjectId: string; status: string }[] }).reports;
    expect(listed).toHaveLength(1);
    const reportId = listed[0]!.id;

    const sfCasesBefore = await s.runtimeFor("love", "sf")!.readState(n => n.safetyCases());
    const sfCase = sfCasesBefore.find(c => c.memberId === di.memberId);
    expect(sfCase).toBeDefined();
    const caseId = sfCase!.id;

    // Cross-app isolation: friendship cannot dismiss/close a love:sf report/case.
    expect(await (await staff(s, "saf-tok", "POST", "/apps/friendship/safety/dismiss", {
      reportId,
      note: "wrong app report check",
    })).json()).toEqual({ ok: false, reason: "unknown_report" });
    expect(await (await staff(s, "saf-tok", "POST", "/apps/friendship/safety/close", {
      caseId,
      note: "wrong app case check",
    })).json()).toEqual({ ok: false, reason: "unknown_case" });

    // Dismiss SF report via /apps/love/safety/dismiss WITHOUT ?city=sf.
    const dismissRes = await staff(s, "saf-tok", "POST", "/apps/love/safety/dismiss", {
      reportId,
      note: "reviewed and dismissed sf report",
    });
    expect(dismissRes.status).toBe(200);
    expect(await dismissRes.json()).toEqual({ ok: true });
    expect(await s.runtimeFor("love", "sf")!.readState(n => n.safetyReports())).toEqual([
      expect.objectContaining({ id: reportId, status: "dismissed" }),
    ]);

    // Close SF case via /apps/love/safety/close WITHOUT ?city=sf.
    const closeRes = await staff(s, "saf-tok", "POST", "/apps/love/safety/close", {
      caseId,
      note: "reviewed and closed sf case",
    });
    expect(closeRes.status).toBe(200);
    expect(await closeRes.json()).toEqual({ ok: true });
    expect(await s.runtimeFor("love", "sf")!.readState(n => n.safetyCases().find(c => c.id === caseId))).toMatchObject({
      id: caseId,
      status: "closed",
    });
  }, T);

  test("5. ban with reportId on an SF member verifies report ownership on love:sf without ?city=sf", async () => {
    const db = await fresh();
    const clock = new SimClock(START);
    const s = await createService(clock);

    const edPhone = newPhone();
    const floPhone = newPhone();
    await joinSf(s, "love", edPhone, "Ed", 33);
    const floLove = await joinSf(s, "love", floPhone, "Flo", 31);
    const floFriendship = await joinSf(s, "friendship", floPhone, "Flo", 31);

    expect(await text(s, clock, edPhone, "report Flo, she asked me for money on venmo", "love")).toBe("handled");
    expect(await s.runtimeFor("love", "nyc")!.readState(n => n.safetyReports())).toEqual([]);
    const sfReports = await s.runtimeFor("love", "sf")!.readState(n => n.safetyReports());
    expect(sfReports).toHaveLength(1);
    const reportId = sfReports[0]!.id;

    // Cross-app ownership check still refuses banning on friendship using a love:sf reportId.
    const wrongApp = await staff(s, "saf-tok", "POST", "/apps/friendship/safety/ban", {
      memberId: floFriendship.memberId,
      by: "person",
      note: "foreign app report should be refused",
      reportId,
    });
    expect(wrongApp.status).toBe(409);
    expect(await wrongApp.json()).toEqual({ ok: false, reason: "unknown_report" });
    expect(await db`select id from platform.bans`).toEqual([]);

    // Ban on /apps/love/safety/ban WITHOUT ?city=sf -> resolves to love:sf, verifies report ownership, succeeds.
    const res = await staff(s, "saf-tok", "POST", "/apps/love/safety/ban", {
      memberId: floLove.memberId,
      by: "person",
      note: "confirmed scam on love sf",
      reportId,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });

    expect(await db`select scope, report_id from platform.bans`).toEqual([{ scope: "person", report_id: reportId }]);
    expect(await s.runtimeFor("love", "sf")!.readState(n => n.safetyReports())).toEqual([
      expect.objectContaining({ id: reportId, status: "banned" }),
    ]);
    expect(await s.runtimeFor("love", "sf")!.readState(n => n.trust.level(floLove.memberId))).toBe("hold");
    expect(await s.runtimeFor("friendship", "sf")!.readState(n => n.trust.level(floFriendship.memberId))).toBe("hold");
    expect(await db`select app_id, account_status from network.members where person_id = ${floLove.personId}::uuid order by app_id`).toEqual([
      { app_id: "friendship", account_status: "restricted" },
      { app_id: "love", account_status: "restricted" },
    ]);
  }, T);

  test("6. verify() age fail on friendship:sf cleans love photos, photo relay offers & ratings cross-app and invalidates snapshot caches", async () => {
    const db = await fresh();
    const dir = mkdtempSync(join(tmpdir(), "mc-verify-cleanup-"));
    dirs.push(dir);
    const clock = new SimClock(START);
    const rater: PhotoRater = {
      id: "fake",
      rate: async () => ({ face: 0.5, body: 0.5, overall: 0.5, confidence: 0.9, model: "fake" }),
    };
    const s = await createService(clock, {
      photoStorage: new LocalDiskPhotoStorage(dir),
      photoRater: rater,
    });

    const mayaPhone = newPhone();
    const noahPhone = newPhone();
    const mayaLove = await joinSf(s, "love", mayaPhone, "Maya", 30);
    const mayaFriendship = await joinSf(s, "friendship", mayaPhone, "Maya", 30);
    const noahLove = await joinSf(s, "love", noahPhone, "Noah", 31);
    expect(mayaFriendship.personId).toBe(mayaLove.personId);

    const uploaded = await s.photos.upload(mayaLove.personId, "love", jpeg(), PHOTO_CONSENT.version);
    expect(uploaded.ok).toBe(true);
    if (!uploaded.ok) throw new Error(`photo upload failed: ${uploaded.reason}`);

    // Seed an active photo relay offer on love for Maya so we verify photoRelay.endFor(pid) cross-app cleanup.
    const offerId = "pof_0123456789abcdef0123456789abcdef";
    const nowDate = new Date(clock.now());
    await db`insert into platform.photo_offers (
        id, request_key, app_id, thread_id, sender_person_id, recipient_person_id,
        sender_member_id, recipient_member_id, photo_ids, photo_sha256, photo_count,
        consent_id, consented_at, policy_version, phase, answer_by,
        created_at, changed_at, checked_at
      ) values (
        ${offerId}, 'req_mc_verify_age_fail', 'love', 'love.opp_mc_verify',
        ${mayaLove.personId}::uuid, ${noahLove.personId}::uuid,
        ${mayaLove.memberId}, ${noahLove.memberId},
        ${db.array([uploaded.value.id], "TEXT")}, ${db.array(["a".repeat(64)], "TEXT")}, 1,
        'consent_mc_verify_age_fail', ${nowDate}, ${PHOTO_CONSENT.version}, 'asking',
        ${new Date(clock.now() + 60 * MINUTE)}, ${nowDate}, ${nowDate}, ${nowDate}
      )`;

    const photoCount = async () => (await db<{ n: number }[]>`select count(*)::int as n from platform.photos where person_id = ${mayaLove.personId}::uuid`)[0]!.n;
    const ratingCount = async () => (await db<{ n: number }[]>`select count(*)::int as n from network.facets
      where app_id = 'love' and member_id = ${mayaLove.memberId} and (id = ${`${mayaLove.memberId}:appearance`} or source = 'photo_rater')`)[0]!.n;
    const offerEnded = async () => (await db<{ party_ended: boolean }[]>`select party_ended from platform.photo_offers where id = ${offerId}`)[0]!.party_ended;

    expect(await photoCount()).toBe(1);
    expect(await ratingCount()).toBe(1);
    expect(await offerEnded()).toBe(false);
    expect(readdirSync(dir)).toHaveLength(1);

    // Warm snapshot caches across all 4 runtimes, then track invalidateSnapshotCache calls.
    const invalidations: Record<string, number> = {};
    for (const [id, rt] of s.runtimes) {
      await rt.sharedContext("warmup");
      expect((rt as unknown as { snapDirty: boolean }).snapDirty).toBe(false);
      invalidations[id] = 0;
      const orig = rt.invalidateSnapshotCache.bind(rt);
      rt.invalidateSnapshotCache = () => {
        invalidations[id] = (invalidations[id] ?? 0) + 1;
        orig();
      };
    }

    // Non-age verification (liveness) on friendship:sf WITHOUT ?city=sf invalidates friendship:sf only.
    const livenessRes = await staff(s, "saf-tok", "POST", `/apps/friendship/members/${mayaFriendship.memberId}/verify`, {
      check: "liveness",
      result: "pass",
      note: "liveness verified on sf",
    });
    expect(livenessRes.status).toBe(200);
    expect(await livenessRes.json()).toEqual({ ok: true });
    expect(invalidations).toEqual({
      "love:nyc": 0,
      "love:sf": 0,
      "friendship:nyc": 0,
      "friendship:sf": 1,
    });
    expect((s.runtimeFor("friendship", "sf") as unknown as { snapDirty: boolean }).snapDirty).toBe(true);

    // Re-warm friendship:sf and reset counts before age failure.
    await s.runtimeFor("friendship", "sf")!.sharedContext("warmup");
    for (const id of Object.keys(invalidations)) invalidations[id] = 0;

    // Age failure on friendship:sf WITHOUT ?city=sf -> deletes love photos, photo relay offers & ratings cross-app
    // and immediately invalidates snapshot caches across ALL runtimes.
    const ageFailRes = await staff(s, "saf-tok", "POST", `/apps/friendship/members/${mayaFriendship.memberId}/verify`, {
      check: "age",
      result: "fail",
      note: "age verification failed on friendship sf",
    });
    expect(ageFailRes.status).toBe(200);
    expect(await ageFailRes.json()).toEqual({ ok: true });

    expect(await photoCount()).toBe(0);
    expect(await ratingCount()).toBe(0);
    expect(await offerEnded()).toBe(true);
    expect(readdirSync(dir)).toHaveLength(0);

    expect(invalidations).toEqual({
      "love:nyc": 1,
      "love:sf": 1,
      "friendship:nyc": 1,
      "friendship:sf": 1,
    });
    for (const rt of s.runtimes.values()) {
      expect((rt as unknown as { snapDirty: boolean }).snapDirty).toBe(true);
    }
  }, T);

  test("7. GET /signals resolves SF openCases and ageInDoubt without ?city=sf", async () => {
    const db = await fresh();
    const clock = new SimClock(START);
    const s = await createService(clock);

    const reporterPhone = newPhone();
    const adultPhone = newPhone();
    await joinSf(s, "friendship", reporterPhone, "Iris", 30);
    const adult = await joinSf(s, "friendship", adultPhone, "Jude", 34);

    // Open a safety case on friendship:sf for Jude.
    expect(await text(s, clock, reporterPhone, "report Jude, he was rude and kept texting me", "friendship")).toBe("handled");
    const sfCase = (await s.runtimeFor("friendship", "sf")!.readState(n => n.safetyCases())).find(c => c.memberId === adult.memberId);
    expect(sfCase).toBeDefined();

    // Record a waiting agent safety_concern signal for Jude.
    await db`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from)
      values ('friendship', 'sig_mc_sf_1', ${adult.memberId}, 'fact', 'flagged in sf conversation',
        ${db.array(["signal:safety_concern"], "TEXT")}, 'agent_private', 'inferred', 'agent', 0.9, 'proposed', ${new Date(clock.now())})`;

    // Reviewer calls GET /apps/friendship/signals WITHOUT ?city=sf -> finds SF open caseId and sees adult evidence (not falsely minor).
    const res = await staff(s, "friendship-rev-tok", "GET", "/apps/friendship/signals");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; signals: { id: string; memberId: string; kind: string; evidence?: string; minor?: boolean; caseId: string | null }[] };
    expect(body.ok).toBe(true);
    expect(body.signals).toEqual([
      expect.objectContaining({
        id: "sig_mc_sf_1",
        memberId: adult.memberId,
        kind: "safety_concern",
        evidence: "flagged in sf conversation",
        caseId: sfCase!.id,
      }),
    ]);
  }, T);
});
