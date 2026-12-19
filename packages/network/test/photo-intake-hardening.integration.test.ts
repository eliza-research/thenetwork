import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";
import { APPS } from "../../platform/src/apps.ts";
import { LocalDiskPhotoStorage, PHOTO_CONSENT, photoSha256Hex } from "../../platform/src/photos.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { PHOTO_TEXT, PhotoIntake } from "../service/photoIntake.ts";
import { NetworkService } from "../service/service.ts";
import { START } from "./mini.ts";

const VALID_JPEG = Uint8Array.of(
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  0xff, 0xdb, 0x00, 0x43, 0x00,
  ...Array(64).fill(16),
  0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00,
  0xff, 0xc4, 0x00, 0x14, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0xff, 0xc4, 0x00, 0x14, 0x10, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x7f, 0xff, 0xd9,
);

describe.skipIf(!pgAvailable)("photo intake hardening (Postgres)", () => {
  let url = "";
  let sql: SQL;
  const dirs: string[] = [];
  const services: NetworkService[] = [];

  beforeAll(async () => {
    url = await migratedDb("photo_intake_hardening");
    sql = new SQL(url);
  });

  afterAll(async () => {
    for (const s of services) await s.close().catch(() => {});
    if (sql) await sql.close();
    if (url) await dropDb(url);
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  async function enrollSlopAdult(svc: NetworkService, e164: string, firstName: string, consented: boolean) {
    const joined = await svc.accounts.join(
      APPS.slop,
      { e164, personId: null },
      {
        firstName,
        age: 29,
        homeCity: "nyc",
        consent: { sms: true, version: APPS.slop.consent.version },
      },
    );
    if (!joined.ok) throw new Error(`join failed: ${joined.error}`);
    const person = (await svc.accounts.personFor(e164))!;
    const [row] = await sql<{ phone_hash: string }[]>`select phone_hash from platform.people where id = ${person.id}::uuid`;
    if (consented) {
      expect(await svc.photoLinks.recordConsent(person.id, "slop")).toBe(true);
    }
    return { person, phoneHash: row!.phone_hash, membership: joined.membership };
  }

  test("deleteRequest preserves banned persons' stored evidence photos in Postgres and disk without replying", async () => {
    const dir = mkdtempSync(join(tmpdir(), "photo-intake-ban-del-"));
    dirs.push(dir);
    const clock = new SimClock(START);
    const replies: { to: string; text: string }[] = [];
    const svc = new NetworkService({
      url,
      clock,
      instance: "photo-intake-ban-del",
      log: () => {},
      env: { PLATFORM_ENV: "dev" },
      networks: [{ id: "slop:nyc", matchingEnabled: false }],
      tokens: "admin:adm-tok",
      webhookSecret: "whsec_photo_intake_1",
      network: { seed: 1 },
      photoStorage: new LocalDiskPhotoStorage(dir),
      notify: false,
      adapter: () => new DryRunAdapter(line => { void line; }),
      reviewJudge: holdEveryItem.judge,
    });
    services.push(svc);
    await svc.start();

    const origReply = (svc.photoIntake as unknown as { d: { reply: (e164: string, text: string, key: string) => Promise<void> } }).d;
    origReply.reply = async (to, text) => { replies.push({ to, text }); };

    const bannedPhone = "+12125550901";
    const activePhone = "+12125550902";
    const { person: bannedPerson, phoneHash: bannedPhoneHash } = await enrollSlopAdult(svc, bannedPhone, "Ana", true);
    const { person: activePerson } = await enrollSlopAdult(svc, activePhone, "Bo", true);

    const up1 = await svc.photos.upload(bannedPerson.id, "slop", VALID_JPEG, PHOTO_CONSENT.version);
    const up2 = await svc.photos.upload(activePerson.id, "slop", VALID_JPEG, PHOTO_CONSENT.version);
    expect(up1.ok).toBe(true);
    expect(up2.ok).toBe(true);
    expect(readdirSync(dir)).toHaveLength(2);

    await svc.people.ban({
      id: `ban_${randomUUID()}`,
      phoneHash: bannedPhoneHash,
      personId: bannedPerson.id,
      scope: "person",
      reason: "safety investigation",
      reportId: null,
      bannedBy: "safety@example.org",
      at: clock.now(),
    });

    expect(await svc.photoIntake.deleteRequest(bannedPhone, "DELETE PHOTOS", "ref_banned_del")).toBe(true);
    expect(replies).toEqual([]);
    const bannedRows = await sql`select id from platform.photos where person_id = ${bannedPerson.id}::uuid and deleted_at is null`;
    expect(bannedRows).toHaveLength(1);
    expect(readdirSync(dir)).toHaveLength(2);

    expect(await svc.photoIntake.deleteRequest(activePhone, "DELETE PHOTOS", "ref_active_del")).toBe(true);
    expect(replies).toEqual([{ to: activePhone, text: PHOTO_TEXT.deleted(1) }]);
    const activeRows = await sql`select id from platform.photos where person_id = ${activePerson.id}::uuid and deleted_at is null`;
    expect(activeRows).toHaveLength(0);
    expect(readdirSync(dir)).toHaveLength(1);
  });

  test("photosIn enforces active platform.staff_safety_holds before recording consent prompts or fetching attachments", async () => {
    const dir = mkdtempSync(join(tmpdir(), "photo-intake-held-"));
    dirs.push(dir);
    const clock = new SimClock(START);
    const fetched: string[] = [];
    const replies: { to: string; text: string }[] = [];
    const svc = new NetworkService({
      url,
      clock,
      instance: "photo-intake-held",
      log: () => {},
      env: { PLATFORM_ENV: "dev" },
      networks: [{ id: "slop:nyc", matchingEnabled: false }],
      tokens: "admin:adm-tok",
      webhookSecret: "whsec_photo_intake_2",
      network: { seed: 1 },
      photoStorage: new LocalDiskPhotoStorage(dir),
      fetchMedia: async mediaUrl => { fetched.push(mediaUrl); return VALID_JPEG; },
      notify: false,
      adapter: () => new DryRunAdapter(() => {}),
      reviewJudge: holdEveryItem.judge,
    });
    services.push(svc);
    await svc.start();

    const deps = (svc.photoIntake as unknown as { d: { reply: (e164: string, text: string, key: string) => Promise<void> } }).d;
    deps.reply = async (to, text) => { replies.push({ to, text }); };

    const unconsentedHeldPhone = "+12125550911";
    const consentedHeldPhone = "+12125550912";
    const { person: cam, phoneHash: camPhoneHash } = await enrollSlopAdult(svc, unconsentedHeldPhone, "Cam", false);
    const { person: dana } = await enrollSlopAdult(svc, consentedHeldPhone, "Dana", true);

    await sql`insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at, origin)
      values (${cam.id}::uuid, 'slop', gen_random_uuid(), ${new Date(clock.now())}, 'staff'),
             (${dana.id}::uuid, null, gen_random_uuid(), ${new Date(clock.now())}, 'staff')`;

    const camOut = await svc.photoIntake.photosIn(unconsentedHeldPhone, ["https://media.blooio.com/cam.jpg"], "ref_cam_held");
    const danaOut = await svc.photoIntake.photosIn(consentedHeldPhone, ["https://media.blooio.com/dana.jpg"], "ref_dana_held");

    expect(camOut).toEqual({ outcome: "discarded", reason: "not_member" });
    expect(danaOut).toEqual({ outcome: "discarded", reason: "not_member" });
    expect(fetched).toEqual([]);
    expect(readdirSync(dir)).toHaveLength(0);
    const pendingRows = await sql`select 1 from platform.pending_texts where phone_hash = ${camPhoneHash} and kind = 'photo_consent'`;
    expect(pendingRows).toHaveLength(0);
    expect(replies).toEqual([]);
  });

  test("photosIn rolls back any photo stored when a staff safety hold lands after the initial upload check and halts the batch without replying", async () => {
    const dir = mkdtempSync(join(tmpdir(), "photo-intake-latehold-"));
    dirs.push(dir);
    const clock = new SimClock(START);
    const fetched: string[] = [];
    const replies: { to: string; text: string }[] = [];
    const svc = new NetworkService({
      url,
      clock,
      instance: "photo-intake-latehold",
      log: () => {},
      env: { PLATFORM_ENV: "dev" },
      networks: [{ id: "slop:nyc", matchingEnabled: false }],
      tokens: "admin:adm-tok",
      webhookSecret: "whsec_photo_intake_latehold",
      network: { seed: 1 },
      photoStorage: new LocalDiskPhotoStorage(dir),
      fetchMedia: async mediaUrl => {
        fetched.push(mediaUrl);
        return VALID_JPEG;
      },
      notify: false,
      adapter: () => new DryRunAdapter(() => {}),
      reviewJudge: holdEveryItem.judge,
    });
    services.push(svc);
    await svc.start();

    const deps = (svc.photoIntake as unknown as { d: { reply: (e164: string, text: string, key: string) => Promise<void> } }).d;
    deps.reply = async (to, text) => { replies.push({ to, text }); };

    const gracePhone = "+12125550925";
    const { person: grace } = await enrollSlopAdult(svc, gracePhone, "Grace", true);

    const origRefusal = svc.photoLinks.refusal.bind(svc.photoLinks);
    let refusalCalls = 0;
    svc.photoLinks.refusal = async (personId, app) => {
      refusalCalls += 1;
      const res = await origRefusal(personId, app);
      if (personId === grace.id && refusalCalls === 2) {
        await sql`insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at, origin)
          values (${grace.id}::uuid, 'slop', gen_random_uuid(), ${new Date(clock.now())}, 'staff')`;
      }
      return res;
    };

    const graceOut = await svc.photoIntake.photosIn(
      gracePhone,
      ["https://media.blooio.com/grace1.jpg", "https://media.blooio.com/grace2.jpg"],
      "ref_grace_latehold",
    );
    expect(graceOut).toEqual({ outcome: "discarded", reason: "not_member" });
    expect(fetched).toEqual(["https://media.blooio.com/grace1.jpg"]);
    expect(replies).toEqual([]);
    expect(await sql`select id from platform.photos where person_id = ${grace.id}::uuid`).toHaveLength(0);
    expect(readdirSync(dir)).toHaveLength(0);
  });

  test("photosIn re-checks holderRefused after media fetch and halts remaining fetches silently on banned media hashes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "photo-intake-midfetch-"));
    dirs.push(dir);
    const clock = new SimClock(START);
    const fetched: string[] = [];
    const replies: { to: string; text: string }[] = [];
    let onFetch: ((mediaUrl: string) => Promise<void>) | undefined;
    const svc = new NetworkService({
      url,
      clock,
      instance: "photo-intake-midfetch",
      log: () => {},
      env: { PLATFORM_ENV: "dev" },
      networks: [{ id: "slop:nyc", matchingEnabled: false }],
      tokens: "admin:adm-tok",
      webhookSecret: "whsec_photo_intake_3",
      network: { seed: 1 },
      photoStorage: new LocalDiskPhotoStorage(dir),
      fetchMedia: async mediaUrl => {
        fetched.push(mediaUrl);
        await onFetch?.(mediaUrl);
        return VALID_JPEG;
      },
      notify: false,
      adapter: () => new DryRunAdapter(() => {}),
      reviewJudge: holdEveryItem.judge,
    });
    services.push(svc);
    await svc.start();

    const deps = (svc.photoIntake as unknown as { d: { reply: (e164: string, text: string, key: string) => Promise<void> } }).d;
    deps.reply = async (to, text) => { replies.push({ to, text }); };

    const evePhone = "+12125550921";
    const finnPhone = "+12125550922";
    const { person: eve } = await enrollSlopAdult(svc, evePhone, "Eve", true);
    const { person: finn } = await enrollSlopAdult(svc, finnPhone, "Finn", true);

    onFetch = async () => {
      await sql`insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at, origin)
        values (${eve.id}::uuid, 'slop', gen_random_uuid(), ${new Date(clock.now())}, 'staff')`;
    };
    const eveOut = await svc.photoIntake.photosIn(evePhone, ["https://media.blooio.com/eve1.jpg", "https://media.blooio.com/eve2.jpg"], "ref_eve_midhold");
    expect(eveOut).toEqual({ outcome: "discarded", reason: "not_member" });
    expect(fetched).toEqual(["https://media.blooio.com/eve1.jpg"]);
    expect(await sql`select id from platform.photos where person_id = ${eve.id}::uuid`).toHaveLength(0);

    fetched.length = 0;
    replies.length = 0;
    onFetch = undefined;
    await sql`insert into platform.banned_media_hashes (sha256_hex, person_id, banned_at)
      values (${photoSha256Hex(VALID_JPEG)}, null, ${clock.now()})
      on conflict (sha256_hex) do nothing`;

    const finnOut = await svc.photoIntake.photosIn(finnPhone, ["https://media.blooio.com/finn1.jpg", "https://media.blooio.com/finn2.jpg"], "ref_finn_banned_hash");
    expect(finnOut).toEqual({ outcome: "discarded", reason: "banned" });
    expect(fetched).toEqual(["https://media.blooio.com/finn1.jpg"]);
    expect(replies).toEqual([]);
    expect(await sql`select id from platform.photos where person_id = ${finn.id}::uuid`).toHaveLength(0);
  });
});

describe("photo intake hardening (pure)", () => {
  test("deleteRequest blocks erasure when any verified phone hash or account ban applies even with photo storage off", async () => {
    const replies: string[] = [];
    let deleteCalls = 0;
    const intake = new PhotoIntake({
      people: {
        phoneHashesOf: async () => ["hash_primary_banned", "hash_secondary_clean"],
        isBanned: async (hash: string) => hash === "hash_primary_banned",
      } as never,
      accounts: {
        personFor: async () => ({ id: "person_banned_2phone" }),
        banned: async () => false,
      } as never,
      photos: {
        mayTake: async () => "photos_off",
        deleteFor: async () => { deleteCalls++; return 2; },
      } as never,
      links: {
        refusal: async () => ({ ok: false, reason: "photos_off" }),
        issue: async () => ({ ok: false, reason: "photos_off" }),
        recordConsent: async () => false,
      },
      phoneKey: e164 => `key:${e164}`,
      now: () => 1_000,
      fetchMedia: async () => undefined,
      reply: async (_to, text) => { replies.push(text); },
    });

    expect(await intake.deleteRequest("+12125550931", "Please delete all my photos", "ref_p1")).toBe(true);
    expect(deleteCalls).toBe(0);
    expect(replies).toEqual([]);
  });

  test("photosIn restricts photo_not_adult notice to adults_only/not_verified, passes holderRefused to upload, and removes photos if a hold lands mid-upload", async () => {
    const replies: string[] = [];
    const fetched: string[] = [];
    const removed: string[] = [];
    let linkReason: "held" | "daily_limit" | "adults_only" | undefined = "held";
    let holdAfterInitialUploadCheck = false;
    let consent: string | undefined = PHOTO_CONSENT.version;
    const hits = new Set<string>();

    const intake = new PhotoIntake({
      people: {
        getMembership: async () => ({ state: "active", profile: { photoConsent: consent } }),
        putPending: async () => {},
        hit: async (key: string) => {
          const ok = !hits.has(key);
          hits.add(key);
          return { count: ok ? 1 : 2, prevAt: ok ? null : 1_000, ok };
        },
      } as never,
      accounts: {
        personFor: async () => ({ id: "person_hold_pure" }),
      } as never,
      photos: {
        mayTake: async () => undefined,
        upload: async (_personId: string, _app: string, _bytes: Uint8Array, _consent: string | undefined, holderRefused?: () => Promise<boolean>) => {
          if (holderRefused && await holderRefused()) return { ok: false, reason: "not_member" as const };
          if (holdAfterInitialUploadCheck) linkReason = "held";
          return { ok: true, value: { id: "ph_late_1" } };
        },
        remove: async (_personId: string, _app: string, id: string) => {
          removed.push(id);
          return true;
        },
      } as never,
      links: {
        refusal: async () => (linkReason ? { ok: false, reason: linkReason } : undefined),
        issue: async () => ({ ok: false, reason: "held" }),
        recordConsent: async () => false,
      },
      phoneKey: e164 => e164,
      now: () => 1_000,
      fetchMedia: async mediaUrl => {
        fetched.push(mediaUrl);
        if (!holdAfterInitialUploadCheck) consent = undefined;
        return new Uint8Array([1, 2, 3]);
      },
      reply: async (_to, text) => { replies.push(text); },
    });

    const preHeld = await intake.photosIn("+12125550941", ["https://media.blooio.com/1.jpg"], "ref_pre_held");
    expect(preHeld).toEqual({ outcome: "discarded", reason: "not_member" });
    expect(fetched).toEqual([]);
    expect(replies).toEqual([]);

    linkReason = "daily_limit";
    const dailyLimited = await intake.photosIn("+12125550941", ["https://media.blooio.com/1.jpg"], "ref_daily_limit");
    expect(dailyLimited).toEqual({ outcome: "discarded", reason: "not_member" });
    expect(replies).toEqual([]);

    linkReason = "adults_only";
    const notAdult = await intake.photosIn("+12125550941", ["https://media.blooio.com/1.jpg"], "ref_not_adult");
    expect(notAdult).toEqual({ outcome: "discarded", reason: "adults_only" });
    expect(replies).toEqual([PHOTO_TEXT.notAdult]);

    linkReason = undefined;
    replies.length = 0;
    const midRevoked = await intake.photosIn("+12125550941", ["https://media.blooio.com/1.jpg", "https://media.blooio.com/2.jpg"], "ref_mid_consent_clear");
    expect(midRevoked).toEqual({ outcome: "discarded", reason: "not_member" });
    expect(fetched).toEqual(["https://media.blooio.com/1.jpg"]);
    expect(replies).toEqual([]);

    fetched.length = 0;
    consent = PHOTO_CONSENT.version;
    holdAfterInitialUploadCheck = true;
    const lateHeld = await intake.photosIn("+12125550941", ["https://media.blooio.com/1.jpg", "https://media.blooio.com/2.jpg"], "ref_late_hold");
    expect(lateHeld).toEqual({ outcome: "discarded", reason: "not_member" });
    expect(fetched).toEqual(["https://media.blooio.com/1.jpg"]);
    expect(removed).toEqual(["ph_late_1"]);
    expect(replies).toEqual([]);
  });

  test("consentAnswer suppresses NO PHOTOS reply when sender is banned or no longer a live member", async () => {
    const replies: string[] = [];
    let banned = true;
    let live = true;

    const intake = new PhotoIntake({
      people: {
        getPending: async () => ({ phoneHash: "k", kind: "photo_consent", app: "slop", name: null, age: null, at: 1_000 }),
        deletePending: async () => {},
        getMembership: async () => (live ? { state: "active", profile: {} } : { state: "removed", profile: {} }),
        phoneHashesOf: async () => ["k"],
        isBanned: async () => banned,
      } as never,
      accounts: {
        personFor: async () => ({ id: "p_no_consent" }),
        banned: async () => banned,
      } as never,
      photos: {
        mayTake: async () => (banned ? "banned" : undefined),
      } as never,
      links: {
        refusal: async () => (banned ? { ok: false, reason: "banned" } : undefined),
        issue: async () => ({ ok: false, reason: "banned" }),
        recordConsent: async () => false,
      },
      phoneKey: e164 => e164,
      now: () => 2_000,
      fetchMedia: async () => undefined,
      reply: async (_to, text) => { replies.push(text); },
    });

    expect(await intake.consentAnswer("+12125550951", "NO PHOTOS", "ref_no_banned", "slop")).toBe(true);
    expect(replies).toEqual([]);

    banned = false;
    live = false;
    expect(await intake.consentAnswer("+12125550951", "NO PHOTOS", "ref_no_left", "slop")).toBe(true);
    expect(replies).toEqual([]);

    live = true;
    expect(await intake.consentAnswer("+12125550951", "NO PHOTOS", "ref_no_live", "slop")).toBe(true);
    expect(replies).toEqual([PHOTO_TEXT.declined]);
  });
});
