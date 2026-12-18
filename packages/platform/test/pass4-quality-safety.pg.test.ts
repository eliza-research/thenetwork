import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import type { Member } from "../../core/src/types.ts";
import { loadSnapshot } from "../../network/service/snapshot.ts";
import { NetworkService } from "../../network/service/service.ts";
import { Accounts } from "../src/accounts.ts";
import { APPS } from "../src/apps.ts";
import { PgPeopleStore } from "../src/pg-store.ts";
import { PHOTO_CONSENT, PgPhotoStore, PhotoService, photoSha256Hex, type PhotoStorage, type PhotoType } from "../src/photos.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";

const T = 120_000;
const T0 = Date.UTC(2026, 9, 10, 15);
const HASH_KEY = "pass4-pg-test-hash-key";

type SnapshotMember = Member & { accountStatus?: string };
const statusOf = (members: readonly Member[], id: string): string | undefined =>
  (members.find(m => m.id === id) as SnapshotMember | undefined)?.accountStatus;

function jpegWithExif(tag = "GPS 40.7128N 74.0060W"): Uint8Array {
  const exif = new TextEncoder().encode(`Exif\0\0${tag}`);
  const app1 = [0xff, 0xe1, 0, exif.length + 2, ...exif];
  const dqt = [0xff, 0xdb, 0, 4, 0, 0];
  const sof = [0xff, 0xc0, 0, 17, ...new Uint8Array(15)];
  const sos = [0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0, 0x12, 0x34, 0x56];
  return Uint8Array.from([0xff, 0xd8, ...app1, ...dqt, ...sof, ...sos, 0xff, 0xd9]);
}

class MemoryPhotoStorage implements PhotoStorage {
  readonly kind = "local" as const;
  readonly objects = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array, _t: PhotoType) { this.objects.set(key, bytes); }
  async get(key: string) { return this.objects.get(key); }
  async delete(key: string) { this.objects.delete(key); }
}

describe.skipIf(!pgAvailable)("Pass 4 quality, safety quarantine, reliability & banned media (Postgres)", () => {
  let url: string;
  let sql: SQL;
  let people: PgPeopleStore;

  beforeAll(async () => {
    url = await migratedDb("pass4_quality_safety");
    sql = new SQL({ url, max: 4 });
    people = new PgPeopleStore(url);
  }, T);

  afterAll(async () => {
    await people?.close();
    await sql?.close();
    if (url) await dropDb(url);
  });

  test("migration 0102 tables, constraints, and observatory role isolation", async () => {
    const tables = await sql<{ table_name: string }[]>`
      select table_name from information_schema.tables
      where table_schema = 'platform'
        and table_name in ('person_safety_quarantine', 'person_boundary_signals', 'member_reliability', 'banned_media_hashes')
      order by table_name`;
    expect(tables.map(t => t.table_name)).toEqual([
      "banned_media_hashes",
      "member_reliability",
      "person_boundary_signals",
      "person_safety_quarantine",
    ]);

    const roles = await sql<{ rolname: string }[]>`
      select rolname from pg_roles where rolname in ('network_observatory', 'network_observatory_rw')`;
    for (const { rolname } of roles) {
      for (const tbl of tables.map(t => t.table_name)) {
        const [priv] = await sql<{ ok: boolean }[]>`select has_table_privilege(${rolname}, ${`platform.${tbl}`}, 'SELECT') as ok`;
        expect(priv.ok).toBe(false);
      }
    }

    await expect(sql`
      insert into platform.person_boundary_signals (subject_person_id, subject_phone_hash, reporter_hash, app_id, kind, created_at)
      values (null, 'h_bad', 'r_bad', 'love', 'not_a_kind', ${T0})
    `).rejects.toThrow();
  }, T);

  test("SD-074 cross-app quarantine propagates to loadSnapshot across apps and clears cleanly", async () => {
    const clock = new SimClock(T0);
    const svc = new NetworkService({
      url, clock, env: { PLATFORM_ENV: "dev" },
      networks: [{ id: "love:nyc" }, { id: "friendship:nyc" }, { id: "career:nyc" }],
      notify: false, log: () => {},
      publicApi: { otp: { name: "fake", send: async () => ({ code: "123456" }) } },
    });
    try {
      await svc.start();
      const phone = "+12125550401";
      const jLove = await svc.accounts.join(APPS.love, { e164: phone, personId: null }, { firstName: "Jordan", age: 30, consent: { sms: true, version: APPS.love.consent.version } });
      expect(jLove.ok).toBe(true);
      const personId = (await svc.accounts.personFor(phone))!.id;
      const jFriendship = await svc.accounts.join(APPS.friendship, { e164: phone, personId }, { firstName: "Jordan", age: 30, consent: { sms: true, version: APPS.friendship.consent.version } });
      const jCareer = await svc.accounts.join(APPS.career, { e164: phone, personId }, { firstName: "Jordan", age: 30, consent: { sms: true, version: APPS.career.consent.version } });
      expect([jFriendship.ok, jCareer.ok]).toEqual([true, true]);

      const mFriendship = (await svc.people.getMembership(personId, "friendship"))!.memberId;
      const mCareer = (await svc.people.getMembership(personId, "career"))!.memberId;

      await svc.accounts.recordSafetyQuarantine(personId, "auto_report_hold", "love", "rep-sd074", clock.now());

      const snapFriendship = await loadSnapshot(sql, clock.now(), { app: "friendship" });
      const snapCareer = await loadSnapshot(sql, clock.now(), { app: "career" });
      expect(statusOf(snapFriendship.members, mFriendship)).toBe("restricted");
      expect(statusOf(snapCareer.members, mCareer)).toBe("restricted");

      await svc.accounts.clearSafetyQuarantine(personId, clock.now() + 1000);
      const snapCleared = await loadSnapshot(sql, clock.now() + 1000, { app: "friendship" });
      expect(statusOf(snapCleared.members, mFriendship)).toBe("active");
    } finally {
      await svc.close();
    }
  }, T);

  test("deleteAll preserves quarantine, boundary signals, and reliability; rejoin re-links and projects into loadSnapshot", async () => {
    const clock = new SimClock(T0 + 10_000);
    const svc = new NetworkService({
      url, clock, env: { PLATFORM_ENV: "dev" },
      networks: [{ id: "love:nyc" }, { id: "friendship:nyc" }],
      notify: false, log: () => {},
      publicApi: { otp: { name: "fake", send: async () => ({ code: "123456" }) } },
    });
    try {
      await svc.start();
      const phone = "+12125550402";
      const j1 = await svc.accounts.join(APPS.love, { e164: phone, personId: null }, { firstName: "Casey", age: 31, consent: { sms: true, version: APPS.love.consent.version } });
      expect(j1.ok).toBe(true);
      const oldPersonId = (await svc.accounts.personFor(phone))!.id;
      const pHash = svc.accounts.phoneHash(phone);

      await svc.accounts.recordSafetyQuarantine(oldPersonId, "safety_hold", "love", "hold-1", clock.now());
      await svc.accounts.recordBoundarySignal({ subjectPersonId: oldPersonId, subjectPhoneHash: pHash, reporterHash: "rep_a", appId: "love", kind: "post_meet_block", at: clock.now() });
      await svc.accounts.recordBoundarySignal({ subjectPersonId: oldPersonId, subjectPhoneHash: pHash, reporterHash: "rep_b", appId: "friendship", kind: "checkin_concern", at: clock.now() });
      await svc.accounts.recordBoundarySignal({ subjectPersonId: oldPersonId, subjectPhoneHash: pHash, reporterHash: "rep_c", appId: "friendship", kind: "self_promotion", at: clock.now() });
      await svc.accounts.upsertMemberReliability({
        personId: oldPersonId, phoneHash: pHash, strikes: 5, lateCancels4h: 1, lateCancels24h: 1,
        rescheduleChurn: 1, cleanStreak: 0, resolved90d: 4, completed90d: 1, provisionalNoShow: true, at: clock.now(),
      });

      const deleted = await svc.accounts.deleteAll({ e164: phone, personId: oldPersonId });
      expect(deleted).toBe(true);

      const [qRow] = await sql`select active, reason from platform.person_safety_quarantine where person_id = ${oldPersonId}`;
      expect(qRow).toEqual({ active: true, reason: "safety_hold" });
      const sigRows = await svc.accounts.boundarySignalsForPhone(pHash, 0);
      expect(sigRows.length).toBe(3);
      const relAfterDelete = await svc.accounts.getMemberReliability(oldPersonId);
      expect(relAfterDelete?.strikes).toBe(5);

      clock.advance(60_000);
      const j2 = await svc.accounts.join(APPS.friendship, { e164: phone, personId: null }, { firstName: "Casey", age: 31, consent: { sms: true, version: APPS.friendship.consent.version } });
      expect(j2.ok).toBe(true);
      const newPersonId = (await svc.accounts.personFor(phone))!.id;
      expect(newPersonId).toBe(oldPersonId);
      const newMemberId = (await svc.people.getMembership(newPersonId, "friendship"))!.memberId;

      const relinkedSigs = await svc.accounts.boundarySignalsForPhone(pHash, 0);
      expect(relinkedSigs.every(s => s.subjectPersonId === newPersonId)).toBe(true);
      const relinkedRel = await svc.accounts.getMemberReliability(newPersonId);
      expect(relinkedRel?.personId).toBe(newPersonId);
      expect(relinkedRel?.strikes).toBe(5);

      const snap = await loadSnapshot(sql, clock.now(), { app: "friendship" });
      expect(statusOf(snap.members, newMemberId)).toBe("restricted");
      expect(snap.vampireByMember?.[newMemberId]?.distinctSelfPromoReports90d).toBe(1);
      expect(snap.reliability?.[newMemberId]).toMatchObject({
        strikes: 5,
        lateCancels4h: 1,
        lateCancels24h: 1,
        rescheduleChurn: 1,
        provisionalNoShow: true,
      });
    } finally {
      await svc.close();
    }
  }, T);

  test("startNumberChange blocks active quarantine, staff_safety_holds, and report_safety_carryovers until cleared", async () => {
    const now = T0 + 20_000;
    const accounts = new Accounts(people, { hashKey: HASH_KEY, now: () => now, apps: id => APPS[id], sql });
    const phone = "+12125550403";
    const target = "+12125550404";
    const joined = await accounts.join(APPS.love, { e164: phone, personId: null }, { firstName: "Morgan", age: 30, consent: { sms: true, version: APPS.love.consent.version } });
    expect(joined.ok).toBe(true);
    const personId = (await accounts.personFor(phone))!.id;

    await accounts.recordSafetyQuarantine(personId, "test_quarantine", "love", "q1", now);
    expect(await accounts.startNumberChange(APPS.love, { e164: phone, personId }, target, true, async () => true)).toEqual({ ok: false, error: "review" });
    await accounts.clearSafetyQuarantine(personId, now + 100);

    await sql`insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at, released_apps)
      values (${personId}::uuid, 'love', '00000000-0000-4000-8000-000000000001'::uuid, ${new Date(now)}, '{}'::text[])`;
    expect(await accounts.startNumberChange(APPS.love, { e164: phone, personId }, target, true, async () => true)).toEqual({ ok: false, error: "review" });
    await sql`delete from platform.staff_safety_holds where person_id = ${personId}::uuid`;

    await sql`insert into platform.report_safety_carryovers (app_id, origin_runtime_id, report_id, person_id)
      values ('love', 'love:nyc', 'rep-nc-1', ${personId}::uuid)`;
    expect(await accounts.startNumberChange(APPS.love, { e164: phone, personId }, target, true, async () => true)).toEqual({ ok: false, error: "review" });
    await sql`delete from platform.report_safety_carryovers where person_id = ${personId}::uuid`;

    const okStart = await accounts.startNumberChange(APPS.love, { e164: phone, personId }, target, true, async () => true);
    expect(okStart.ok).toBe(true);
  }, T);

  test("banned photo SHA-256 refuses re-upload by a second adult even with altered EXIF", async () => {
    const now = T0 + 30_000;
    const accounts = new Accounts(people, { hashKey: HASH_KEY, now: () => now, apps: id => APPS[id], sql });
    const phoneA = "+12125550405";
    const phoneB = "+12125550406";
    expect((await accounts.join(APPS.love, { e164: phoneA, personId: null }, { firstName: "Alex", age: 31, consent: { sms: true, version: APPS.love.consent.version } })).ok).toBe(true);
    expect((await accounts.join(APPS.love, { e164: phoneB, personId: null }, { firstName: "Blair", age: 29, consent: { sms: true, version: APPS.love.consent.version } })).ok).toBe(true);
    const personA = (await accounts.personFor(phoneA))!.id;
    const personB = (await accounts.personFor(phoneB))!.id;
    const mA = (await people.getMembership(personA, "love"))!;
    const mB = (await people.getMembership(personB, "love"))!;
    await people.putMembership({ ...mA, profile: { ...mA.profile, photoConsent: PHOTO_CONSENT.version } });
    await people.putMembership({ ...mB, profile: { ...mB.profile, photoConsent: PHOTO_CONSENT.version } });

    const storage = new MemoryPhotoStorage();
    const meta = new PgPhotoStore(sql);
    const photos = new PhotoService({
      people, meta, storage, signingKey: "pass4-photo-key", now: () => now, eligible: async () => true,
    });

    const imgOriginal = jpegWithExif("GPS 40.7128N 74.0060W");
    const imgDifferentExif = jpegWithExif("GPS 34.0522N 118.2437W");
    expect(photoSha256Hex(imgOriginal)).not.toBe(photoSha256Hex(imgDifferentExif));

    const upA = await photos.upload(personA, "love", imgOriginal, PHOTO_CONSENT.version);
    expect(upA.ok).toBe(true);
    expect(await photos.banMediaForPerson(personA)).toBe(1);

    const [hashRow] = await sql`select sha256_hex, person_id from platform.banned_media_hashes where person_id = ${personA}`;
    expect(hashRow?.sha256_hex).toBeTruthy();

    expect(await photos.upload(personB, "love", imgOriginal, PHOTO_CONSENT.version)).toEqual({ ok: false, reason: "banned" });
    expect(await photos.upload(personB, "love", imgDifferentExif, PHOTO_CONSENT.version)).toEqual({ ok: false, reason: "banned" });
  }, T);

  test("member_reliability persistence and VoIP phoneLineType projection into loadSnapshot", async () => {
    const clock = new SimClock(T0 + 40_000);
    const svc = new NetworkService({
      url, clock, env: { PLATFORM_ENV: "dev" },
      networks: [{ id: "friendship:nyc" }],
      notify: false, log: () => {},
      publicApi: { otp: { name: "fake", send: async () => ({ code: "123456" }) } },
    });
    try {
      await svc.start();
      const phone = "+12125550407";
      const j = await svc.accounts.join(APPS.friendship, { e164: phone, personId: null }, {
        firstName: "VoipUser", age: 28, phoneLineType: "voip",
        consent: { sms: true, version: APPS.friendship.consent.version },
      });
      expect(j.ok).toBe(true);
      const personId = (await svc.accounts.personFor(phone))!.id;
      const memberId = (await svc.people.getMembership(personId, "friendship"))!.memberId;

      await svc.accounts.upsertMemberReliability({
        personId, phoneHash: svc.accounts.phoneHash(phone), strikes: 4, lateCancels4h: 2,
        lateCancels24h: 0, rescheduleChurn: 1, cleanStreak: 1, resolved90d: 3, completed90d: 1,
        provisionalNoShow: false, at: clock.now(),
      });

      const snap = await loadSnapshot(sql, clock.now(), { app: "friendship" });
      expect(snap.qualityByMember?.[memberId]?.voipOrPumping).toBe(true);
      expect(snap.reliability?.[memberId]).toMatchObject({
        strikes: 4,
        lateCancels4h: 2,
        rescheduleChurn: 1,
        completedSinceLastNoShow: 1,
      });
    } finally {
      await svc.close();
    }
  }, T);

  test("member reliability follows the verified person across a move and stays separate from new number owners", async () => {
    // spec/qualityAndLeague.md, "Weighted strikes preserve first-no-show grace and decay after two clean attendances"
    // spec/accountPrivacy.md, "Erasure follows the authorized person across a number change"
    const clock = new SimClock(T0 + 80_000);
    const svc = new NetworkService({ url, clock, env: { PLATFORM_ENV: "dev" },
      networks: [{ id: "friendship:nyc" }], notify: false, log: () => {} });
    const oldPhone = "+12125550408", newPhone = "+12125550409";
    const app = APPS.friendship;
    const join = async (e164: string) => {
      const result = await svc.accounts.join(app, { e164, personId: null }, {
        firstName: "Casey", age: 31, consent: { sms: true, version: app.consent.version },
      });
      if (!result.ok) throw new Error(`Fixture join refused: ${result.error}`);
      return result.membership;
    };
    const snapshot = () => loadSnapshot(sql, clock.now(), { app: "friendship" });
    try {
      await svc.start();
      const original = await join(oldPhone);
      await svc.accounts.upsertMemberReliability({ personId: original.personId,
        phoneHash: svc.accounts.phoneHash(oldPhone), strikes: 5 });
      const owner = { e164: oldPhone, personId: original.personId };
      expect(await svc.accounts.startNumberChange(app, owner, newPhone, true, async () => true)).toEqual({ ok: true });
      expect(await svc.accounts.confirmNumberChange(owner, async () => true)).toEqual({ ok: true, e164: newPhone, personId: original.personId });
      expect((await snapshot()).reliability?.[original.memberId]).toMatchObject({ strikes: 5 });

      const replacement = await join(oldPhone);
      expect(replacement.personId).not.toBe(original.personId);
      expect(await svc.accounts.getMemberReliability(replacement.personId)).toBeUndefined();
      expect((await snapshot()).reliability?.[replacement.memberId]).toBeUndefined();

      await people.setPhoneHold(newPhone, "recycled_number", clock.now());
      expect(await svc.accounts.clearHold(newPhone, "new_owner")).toBe(true);
      const recycled = await join(newPhone);
      expect(recycled.personId).not.toBe(original.personId);
      expect(await svc.accounts.getMemberReliability(recycled.personId)).toBeUndefined();
      expect((await snapshot()).reliability?.[recycled.memberId]).toBeUndefined();
    } finally {
      await svc.close();
    }
  }, T);
});
