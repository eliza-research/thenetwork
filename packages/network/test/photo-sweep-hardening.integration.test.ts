import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { canBeMatched } from "../../core/src/policy.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import type { AppId } from "../../platform/src/apps.ts";
import { PgPeopleStore } from "../../platform/src/pg-store.ts";
import {
  LocalDiskPhotoStorage,
  PHOTO_CONSENT,
  PgPhotoStore,
  PhotoService,
  type PhotoHolder,
} from "../../platform/src/photos.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { sweepPhotos } from "../service/photoSweep.ts";
import { automatedFacetPredicate } from "../service/snapshot.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const cat = (...parts: (Uint8Array | number[])[]) => {
  const arrays = parts.map(p => (p instanceof Uint8Array ? p : Uint8Array.from(p)));
  const out = new Uint8Array(arrays.reduce((n, a) => n + a.length, 0));
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
};
const seg = (marker: number, payload: Uint8Array) =>
  cat([0xff, marker, (payload.length + 2) >> 8, (payload.length + 2) & 0xff], payload);
const minimalJpeg = () =>
  cat(
    [0xff, 0xd8],
    seg(0xe0, cat(enc("JFIF\0"), [1, 1, 0, 0, 1, 0, 1, 0, 0])),
    seg(0xdb, new Uint8Array(65)),
    seg(0xc0, new Uint8Array(15)),
    seg(0xc4, new Uint8Array(20)),
    seg(0xda, new Uint8Array(10)),
    enc("PIXELDATA"),
    [0xff, 0xd9],
  );

describe.skipIf(!pgAvailable)("sweepPhotos PostgreSQL 16 hardening", () => {
  const baseNow = Date.UTC(2026, 11, 13, 20, 0, 0);
  const dirs: string[] = [];
  let url = "";
  let sql: SQL;
  let people: PgPeopleStore;
  let seq = 0;

  function scoped<T>(app: AppId, at: number, fn: (tx: SQL) => Promise<T>): Promise<T> {
    return sql.begin(async tx => {
      await tx`select set_config('app.app_id', ${app}, true),
        set_config('app.age_as_of', ${new Date(at).toISOString()}, true)`;
      return fn(tx);
    });
  }

  async function verifiedAdultInDb(personId: string, app: AppId, at: number): Promise<boolean> {
    const m = await people.getMembership(personId, app);
    if (!m || !["active", "paused", "onboarding"].includes(m.state)) return false;
    const rows = await scoped(app, at, tx =>
      tx<{ age: number | null; age_source: boolean; tags: string[] | null }[]>`
        select a.age, (m.age is not null or a.birth_date is not null or a.signup_age_observed) as age_source,
          f.tags
        from network.members m
        join platform.matching_ages a on a.app_id = m.app_id and a.member_id = m.id
        left join network.facets f on f.app_id = m.app_id and f.member_id = m.id
          and f.status <> 'rejected' and ${automatedFacetPredicate(tx, true)}
          and exists (select 1 from unnest(f.tags) t where t like 'verify:age:%')
        where m.app_id = ${app} and m.id = ${m.memberId}
        order by f.valid_from desc nulls last, f.id desc`,
    );
    if (!rows.length || !rows[0]!.age_source || !canBeMatched(rows[0]!.age ?? undefined)) return false;
    const last = rows.find(r => r.tags)?.tags;
    return !last?.includes("verify:age:fail");
  }

  async function dropMemberRatings(personId: string, app: AppId, at: number): Promise<void> {
    const m = await people.getMembership(personId, app);
    if (!m) return;
    await scoped(app, at, tx =>
      tx`delete from network.facets
        where app_id = ${app} and member_id = ${m.memberId}
          and (id = ${`${m.memberId}:appearance`} or (source = 'photo_rater' and privacy_scope = 'agent_private'))`,
    );
  }

  async function createSlopAdult(at: number, age = 29) {
    const k = ++seq;
    const personId = randomUUID();
    const memberId = `slop_sweep_${process.pid}_${k}`;
    const phoneHash = `photo-sweep-hash-${process.pid}-${k}`;
    const e164 = `+1212555${String(2000 + k).padStart(4, "0")}`;
    await people.createPerson({
      id: personId,
      e164,
      method: "otp_sms",
      at,
      lowestAge: age,
      phoneHash,
    });
    await people.putMembership({
      app: "slop",
      personId,
      memberId,
      state: "active",
      review: null,
      firstName: `Member${k}`,
      profile: { photoConsent: PHOTO_CONSENT.version },
      joinedAt: at,
      leftAt: null,
    });
    await scoped("slop", at, async tx => {
      await tx`insert into network.members (app_id, id, person_id, name, home_city, age)
        values ('slop', ${memberId}, ${personId}::uuid, ${`Member${k}`}, 'nyc', ${age})`;
    });
    return { personId, memberId, phoneHash };
  }

  async function writeAppearanceFacet(memberId: string, facetId: string, at: number) {
    await scoped("slop", at, tx =>
      tx`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from)
        values ('slop', ${facetId}, ${memberId}, 'fact', 'appearance score', ${tx.array(["appearance:scored"], "TEXT")}, 'agent_private', 'inferred', 'photo_rater', 0.9, 'confirmed', ${new Date(at)})`,
    );
  }

  async function ratingCount(memberId: string): Promise<number> {
    const [row] = await sql<{ n: number }[]>`
      select count(*)::int as n from network.facets
      where app_id = 'slop' and member_id = ${memberId}
        and (id = ${`${memberId}:appearance`} or (source = 'photo_rater' and privacy_scope = 'agent_private'))`;
    return row!.n;
  }

  async function activePhotoCount(personId: string): Promise<number> {
    const [row] = await sql<{ n: number }[]>`
      select count(*)::int as n from platform.photos
      where person_id = ${personId}::uuid and app_id = 'slop' and deleted_at is null`;
    return row!.n;
  }

  function buildPhotos(at: () => number, logs: string[]) {
    const dir = mkdtempSync(join(tmpdir(), "photo-sweep-hardening-"));
    dirs.push(dir);
    return new PhotoService({
      people,
      meta: new PgPhotoStore(sql),
      storage: new LocalDiskPhotoStorage(dir),
      signingKey: "photo-sweep-test-signing-key",
      now: at,
      log: line => logs.push(line),
      eligible: (personId, app) => verifiedAdultInDb(personId, app, at()),
      banned: personId => people.isBanned("", personId),
      onRemoved: (personId, app) => dropMemberRatings(personId, app, at()),
    });
  }

  beforeAll(async () => {
    url = await migratedDb("photo_sweep_hardening");
    sql = new SQL({ url, max: 2 });
    people = new PgPeopleStore(url);
  }, 120_000);

  afterAll(async () => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    await people?.close();
    await sql?.close();
    if (url) await dropDb(url);
  });

  test("sweepPhotos erases photos and drops ratings when verify:age:fail is recorded on non-canonical facet IDs while ignoring rejected or external-source facets", async () => {
    const logs: string[] = [];
    const photos = buildPhotos(() => baseNow, logs);
    const seenCandidates: PhotoHolder[] = [];
    const originalSweep = photos.sweep.bind(photos);
    photos.sweep = async (candidates = []) => {
      seenCandidates.push(...candidates);
      return originalSweep(candidates);
    };

    const staffPolicyFail = await createSlopAdult(baseNow);
    const verifiedTagFail = await createSlopAdult(baseNow);
    const rejectedOnly = await createSlopAdult(baseNow);

    for (const m of [staffPolicyFail, verifiedTagFail, rejectedOnly]) {
      expect((await photos.upload(m.personId, "slop", minimalJpeg(), PHOTO_CONSENT.version)).ok).toBe(true);
      await writeAppearanceFacet(m.memberId, `${m.memberId}:appearance`, baseNow);
    }

    await scoped("slop", baseNow, async tx => {
      await tx`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from)
        values ('slop', ${`safety-policy:${staffPolicyFail.memberId}`}, ${staffPolicyFail.memberId}, 'fact', 'Staff age check failed', ${tx.array(["verify:age:fail"], "TEXT")}, 'agent_private', 'vouched', 'staff', 0.95, 'confirmed', ${new Date(baseNow)})`;
      await tx`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from)
        values ('slop', ${`${verifiedTagFail.memberId}:verified`}, ${verifiedTagFail.memberId}, 'fact', 'Age assurance fail', ${tx.array(["verify:age:fail"], "TEXT")}, 'agent_private', 'connected_source', 'age_assurance', 1, 'confirmed', ${new Date(baseNow)})`;
      await tx`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from)
        values ('slop', ${`${rejectedOnly.memberId}:verify:age`}, ${rejectedOnly.memberId}, 'fact', 'Rejected draft', ${tx.array(["verify:age:fail"], "TEXT")}, 'agent_private', 'inferred', 'chat', 0.4, 'rejected', ${new Date(baseNow)})`;
      await tx`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from)
        values ('slop', ${`source-suggestion:${rejectedOnly.memberId}:age`}, ${rejectedOnly.memberId}, 'fact', 'Gmail suggestion', ${tx.array(["verify:age:fail"], "TEXT")}, 'agent_private', 'connected_source', 'gmail', 0.5, 'confirmed', ${new Date(baseNow)})`;
    });

    await sweepPhotos({
      photos,
      runtimes: [{ app: { id: "slop" }, scoped: fn => scoped("slop", baseNow, fn) }],
      dropRatings: (personId, app) => dropMemberRatings(personId, app, baseNow),
      log: line => logs.push(line),
      now: () => baseNow,
    });

    expect(seenCandidates).toContainEqual({ personId: staffPolicyFail.personId, app: "slop" });
    expect(seenCandidates).toContainEqual({ personId: verifiedTagFail.personId, app: "slop" });
    expect(seenCandidates).not.toContainEqual({ personId: rejectedOnly.personId, app: "slop" });
    expect([await activePhotoCount(staffPolicyFail.personId), await ratingCount(staffPolicyFail.memberId)]).toEqual([0, 0]);
    expect([await activePhotoCount(verifiedTagFail.personId), await ratingCount(verifiedTagFail.memberId)]).toEqual([0, 0]);
    expect([await activePhotoCount(rejectedOnly.personId), await ratingCount(rejectedOnly.memberId)]).toEqual([1, 1]);
  });

  test("sweepPhotos follows verifiedAdult latest-facet ordering so superseded verify:age:fail checks do not consume sweep slots while newer non-canonical failures erase photos and ratings", async () => {
    const logs: string[] = [];
    const photos = buildPhotos(() => baseNow, logs);
    const seenCandidates: PhotoHolder[] = [];
    const checkedRatings: string[] = [];
    const originalSweep = photos.sweep.bind(photos);
    const originalRatingAllowed = photos.ratingAllowed.bind(photos);
    photos.sweep = async (candidates = []) => {
      seenCandidates.push(...candidates);
      return originalSweep(candidates);
    };
    photos.ratingAllowed = async (personId, app) => {
      checkedRatings.push(personId);
      return originalRatingAllowed(personId, app);
    };

    const clearedLater = await createSlopAdult(baseNow);
    const failedLater = await createSlopAdult(baseNow);

    for (const m of [clearedLater, failedLater]) {
      expect((await photos.upload(m.personId, "slop", minimalJpeg(), PHOTO_CONSENT.version)).ok).toBe(true);
      await writeAppearanceFacet(m.memberId, `${m.memberId}:appearance`, baseNow);
    }

    await scoped("slop", baseNow, async tx => {
      await tx`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from)
        values
          ('slop', ${`${clearedLater.memberId}:verify:age`}, ${clearedLater.memberId}, 'fact', 'Initial age fail', ${tx.array(["verify:age:fail"], "TEXT")}, 'agent_private', 'vouched', 'staff', 0.95, 'confirmed', ${new Date(baseNow - 60_000)}),
          ('slop', ${`recheck:${clearedLater.memberId}`}, ${clearedLater.memberId}, 'fact', 'Recheck passed', ${tx.array(["verify:age:pass"], "TEXT")}, 'agent_private', 'vouched', 'staff', 0.99, 'confirmed', ${new Date(baseNow)}),
          ('slop', ${`gmail:${clearedLater.memberId}`}, ${clearedLater.memberId}, 'fact', 'Imported mail mention', ${tx.array(["verify:age:fail"], "TEXT")}, 'agent_private', 'connected_source', 'gmail', 0.4, 'proposed', ${new Date(baseNow + 60_000)}),
          ('slop', ${`source-suggestion:${clearedLater.memberId}`}, ${clearedLater.memberId}, 'fact', 'Suggested draft', ${tx.array(["verify:age:fail"], "TEXT")}, 'agent_private', 'inferred', 'staff', 0.4, 'proposed', ${new Date(baseNow + 120_000)}),
          ('slop', ${`${failedLater.memberId}:verify:age`}, ${failedLater.memberId}, 'fact', 'Initial age pass', ${tx.array(["verify:age:pass"], "TEXT")}, 'agent_private', 'vouched', 'staff', 0.95, 'confirmed', ${new Date(baseNow - 60_000)}),
          ('slop', ${`recheck:${failedLater.memberId}`}, ${failedLater.memberId}, 'fact', 'Recheck failed', ${tx.array(["verify:age:fail"], "TEXT")}, 'agent_private', 'vouched', 'staff', 0.99, 'confirmed', ${new Date(baseNow)})`;
    });

    await sweepPhotos({
      photos,
      runtimes: [{ app: { id: "slop" }, scoped: fn => scoped("slop", baseNow, fn) }],
      dropRatings: (personId, app) => dropMemberRatings(personId, app, baseNow),
      log: line => logs.push(line),
      now: () => baseNow,
    });

    expect(seenCandidates).not.toContainEqual({ personId: clearedLater.personId, app: "slop" });
    expect(checkedRatings).not.toContain(clearedLater.personId);
    expect(seenCandidates).toContainEqual({ personId: failedLater.personId, app: "slop" });
    expect([await activePhotoCount(clearedLater.personId), await ratingCount(clearedLater.memberId)]).toEqual([1, 1]);
    expect([await activePhotoCount(failedLater.personId), await ratingCount(failedLater.memberId)]).toEqual([0, 0]);
  });

  test("sweepPhotos logs transient photos.sweep and Phase 2 runtime errors (including non-Error rejections) without aborting remaining rating cleanup", async () => {
    const logs: string[] = [];
    const photos = buildPhotos(() => baseNow, logs);
    const staleRated = await createSlopAdult(baseNow);
    await writeAppearanceFacet(staleRated.memberId, `rater:${staleRated.memberId}`, baseNow);

    const originalSweep = photos.sweep.bind(photos);
    photos.sweep = async () => {
      throw "object store unavailable";
    };
    try {
      await sweepPhotos({
        photos,
        runtimes: [{ app: { id: "slop" }, scoped: fn => scoped("slop", baseNow, fn) }],
        dropRatings: (personId, app) => dropMemberRatings(personId, app, baseNow),
        log: line => logs.push(line),
        now: () => baseNow,
      });
    } finally {
      photos.sweep = originalSweep;
    }

    expect(logs).toContain("[photos] sweep: photo retention waits for the next tick: object store unavailable");
    expect(await ratingCount(staleRated.memberId)).toBe(0);

    const phase2Logs: string[] = [];
    let calls = 0;
    await expect(
      sweepPhotos({
        photos,
        runtimes: [
          {
            app: { id: "slop" },
            scoped: async fn => {
              calls += 1;
              if (calls === 2) throw null;
              return scoped("slop", baseNow, fn);
            },
          },
        ],
        dropRatings: (personId, app) => dropMemberRatings(personId, app, baseNow),
        log: line => phase2Logs.push(line),
        now: () => baseNow,
      }),
    ).resolves.toBeUndefined();
    expect(phase2Logs).toContain("[photos] sweep: rated checks on slop wait for the next tick: null");
  });

  test("sweepPhotos rejects non-safe-integer or out-of-range PostgreSQL timestamps before running queries or photos.sweep", async () => {
    const logs: string[] = [];
    const photos = buildPhotos(() => baseNow, logs);
    let sweepCalls = 0;
    const originalSweep = photos.sweep.bind(photos);
    photos.sweep = async (candidates = []) => {
      sweepCalls += 1;
      return originalSweep(candidates);
    };

    try {
      for (const badNow of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY, 253_402_300_800_000]) {
        await expect(
          sweepPhotos({
            photos,
            runtimes: [{ app: { id: "slop" }, scoped: fn => scoped("slop", baseNow, fn) }],
            dropRatings: async () => {},
            log: line => logs.push(line),
            now: () => badNow,
          }),
        ).rejects.toThrow(RangeError);
      }
      expect(sweepCalls).toBe(0);
    } finally {
      photos.sweep = originalSweep;
    }
  });
});
