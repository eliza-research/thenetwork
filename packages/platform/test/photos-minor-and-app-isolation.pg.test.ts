import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, test } from "vitest";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { PgPeopleStore } from "../src/pg-store.ts";
import {
  MemoryPhotoStore,
  PgPhotoStore,
  PHOTO_CONSENT,
  PhotoService,
  type PhotoStorage,
} from "../src/photos.ts";
import { MemoryPeopleStore } from "../src/store.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const cat = (...xs: (Uint8Array | number[])[]) => {
  const parts = xs.map(x => (x instanceof Uint8Array ? x : Uint8Array.from(x)));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
};
const seg = (marker: number, payload: Uint8Array) =>
  cat([0xff, marker, (payload.length + 2) >> 8, (payload.length + 2) & 0xff], payload);
const jfif = () => seg(0xe0, cat(enc("JFIF\0"), [1, 1, 0, 0, 1, 0, 1, 0, 0]));
const minimalJpeg = () =>
  cat(
    [0xff, 0xd8],
    jfif(),
    seg(0xdb, new Uint8Array(65)),
    seg(0xc0, new Uint8Array(15)),
    seg(0xc4, new Uint8Array(20)),
    seg(0xdd, Uint8Array.of(0, 4)),
    seg(0xda, new Uint8Array(10)),
    enc("SCANDATA"),
    [0xff, 0xd9],
  );

function makeMemoryStorage(): PhotoStorage & { map: Map<string, Uint8Array> } {
  const map = new Map<string, Uint8Array>();
  return {
    kind: "local" as const,
    map,
    async put(key, bytes) { map.set(key, new Uint8Array(bytes)); },
    async get(key) { return map.get(key); },
    async delete(key) { map.delete(key); },
  };
}

describe("PhotoService cross-app view isolation and readiness discard", () => {
  test("GET /api/photos/view/:id rejects a signed love photo link served from another app host", async () => {
    const now = Date.UTC(2026, 11, 22, 12, 0, 0);
    const people = new MemoryPeopleStore();
    const meta = new MemoryPhotoStore();
    const storage = makeMemoryStorage();
    const person = await people.createPerson({
      id: randomUUID(),
      e164: "+12125550111",
      method: "otp_sms",
      at: now,
      lowestAge: 28,
      phoneHash: "hash-photo-iso-1",
    });
    await people.putMembership({
      personId: person.id,
      app: "love",
      memberId: "m_love_1",
      state: "active",
      firstName: "Avery",
      profile: {},
      review: null,
      joinedAt: now,
      leftAt: null,
    });
    const svc = new PhotoService({
      people,
      meta,
      storage,
      signingKey: "test-signing-key",
      now: () => now,
      eligible: async () => true,
    });

    const uploaded = await svc.upload(person.id, "love", minimalJpeg(), PHOTO_CONSENT.version);
    expect(uploaded.ok).toBe(true);
    const links = await svc.staffLinks(person.id, "love", "https://slop.date");
    expect(links.ok).toBe(true);
    if (!links.ok) return;
    const link = new URL(links.value[0]!.url);

    // Same app host succeeds.
    const sameApp = await svc.route(
      new Request(`https://slop.date${link.pathname}${link.search}`),
      link.pathname,
      "love",
      async () => null,
    );
    expect(sameApp?.status).toBe(200);

    // Cross-app hosts are refused with 404 even with a valid signature.
    for (const otherApp of ["friendship", "ntwrk", "career"] as const) {
      const crossApp = await svc.route(
        new Request(`https://friends.help${link.pathname}${link.search}`),
        link.pathname,
        otherApp,
        async () => null,
      );
      expect(crossApp?.status, otherApp).toBe(404);
    }
  });

  test("discards a readiness write if photos are removed concurrently during onReadiness", async () => {
    const now = Date.UTC(2026, 11, 22, 12, 0, 0);
    const people = new MemoryPeopleStore();
    const meta = new MemoryPhotoStore();
    const storage = makeMemoryStorage();
    const person = await people.createPerson({
      id: randomUUID(),
      e164: "+12125550112",
      method: "otp_sms",
      at: now,
      lowestAge: 29,
      phoneHash: "hash-photo-iso-2",
    });
    await people.putMembership({
      personId: person.id,
      app: "love",
      memberId: "m_love_2",
      state: "active",
      firstName: "Jordan",
      profile: {},
      review: null,
      joinedAt: now,
      leftAt: null,
    });

    let discarded = false;
    let svcRef: PhotoService | undefined;
    const svc = new PhotoService({
      people,
      meta,
      storage,
      signingKey: "test-signing-key",
      now: () => now,
      eligible: async () => true,
      rater: {
        id: "test-rater",
        async rate() { return null; },
        async rateWithReadiness() {
          return {
            score: null,
            readiness: {
              ready: false,
              usablePhotoCount: 0,
              codes: ["improve_lighting"] as const,
              scope: "agent_private" as const,
            },
          };
        },
      },
      onReadiness: async (pid, app) => {
        await svcRef!.deleteFor(pid, app);
        return {
          discard: async () => {
            discarded = true;
          },
        };
      },
    });
    svcRef = svc;

    const uploaded = await svc.upload(person.id, "love", minimalJpeg(), PHOTO_CONSENT.version);
    expect(uploaded.ok).toBe(true);
    expect(discarded).toBe(true);
  });
});

const urls: string[] = [];
afterAll(async () => {
  for (const u of urls) await dropDb(u);
});

describe.skipIf(!pgAvailable)("PgPhotoStore.holders and sweep enforce ntwrk love-domain revocation", () => {
  test("erases stored ntwrk photos when the member disables their love domain", async () => {
    const dbUrl = await migratedDb("photodomain");
    urls.push(dbUrl);
    const sql = new SQL(dbUrl);
    try {
      const now = Date.UTC(2026, 11, 22, 12, 0, 0);
      const people = new PgPeopleStore(sql);
      const meta = new PgPhotoStore(sql);
      const storage = makeMemoryStorage();
      const svc = new PhotoService({
        people,
        meta,
        storage,
        signingKey: "pg-signing-key",
        now: () => now,
        eligible: async () => true,
      });

      const p = await people.createPerson({
        id: randomUUID(),
        e164: "+12125550113",
        method: "otp_sms",
        at: now,
        lowestAge: 30,
        phoneHash: "hash-photo-iso-3",
      });
      await people.putMembership({
        personId: p.id,
        app: "ntwrk",
        memberId: "m_pg_ntwrk_2",
        state: "active",
        firstName: "Morgan",
        profile: {},
        review: null,
        joinedAt: now,
        leftAt: null,
      });
      await people.setMemberDomain({ personId: p.id, domain: "love", enabled: true, source: "test", at: now });
      const up = await svc.upload(p.id, "ntwrk", minimalJpeg(), PHOTO_CONSENT.version);
      expect(up.ok).toBe(true);
      expect(await svc.holdAllowed(p.id, "ntwrk")).toBe(true);
      expect(await meta.holders(50, now)).toEqual([]);

      await people.disableMemberDomains(p.id, ["love"], "test", now + 1000);
      expect(await svc.holdAllowed(p.id, "ntwrk")).toBe(false);
      expect(await meta.holders(50, now + 1000)).toEqual([{ personId: p.id, app: "ntwrk" }]);
      const swept = await svc.sweep();
      expect(swept.erased).toBe(1);
      expect(await meta.list(p.id, "ntwrk")).toHaveLength(0);
      expect(storage.map.size).toBe(0);
    } finally {
      await sql.close();
    }
  }, 60_000);

  test("preserves legacy ntwrk photos when love domain is enabled via membership_fallback and sweeps once love membership pauses", async () => {
    const dbUrl = await migratedDb("photofallback");
    urls.push(dbUrl);
    const sql = new SQL(dbUrl);
    try {
      const now = Date.UTC(2026, 11, 22, 12, 30, 0);
      const people = new PgPeopleStore(sql);
      const meta = new PgPhotoStore(sql);
      const storage = makeMemoryStorage();
      const svc = new PhotoService({
        people,
        meta,
        storage,
        signingKey: "pg-signing-key",
        now: () => now,
        eligible: async () => true,
      });

      const p = await people.createPerson({
        id: randomUUID(),
        e164: "+12125550114",
        method: "otp_sms",
        at: now,
        lowestAge: 31,
        phoneHash: "hash-photo-iso-4",
      });
      await people.putMembership({
        personId: p.id,
        app: "ntwrk",
        memberId: "m_pg_ntwrk_legacy",
        state: "active",
        firstName: "Taylor",
        profile: {},
        review: null,
        joinedAt: now,
        leftAt: null,
      });
      await people.putMembership({
        personId: p.id,
        app: "love",
        memberId: "m_pg_love_legacy",
        state: "active",
        firstName: "Taylor",
        profile: {},
        review: null,
        joinedAt: now,
        leftAt: null,
      });

      // No platform.member_domains rows exist: love domain is derived via membership_fallback.
      const up = await svc.upload(p.id, "ntwrk", minimalJpeg(), PHOTO_CONSENT.version);
      expect(up.ok).toBe(true);
      expect(await svc.holdAllowed(p.id, "ntwrk")).toBe(true);
      expect(await meta.holders(50, now)).toEqual([]);
      const kept = await svc.sweep();
      expect(kept.erased).toBe(0);
      expect(await meta.list(p.id, "ntwrk")).toHaveLength(1);

      // Once the legacy love membership pauses, membership_fallback disables love and sweep removes ntwrk photos.
      await people.putMembership({
        personId: p.id,
        app: "love",
        memberId: "m_pg_love_legacy",
        state: "paused",
        firstName: "Taylor",
        profile: {},
        review: null,
        joinedAt: now,
        leftAt: null,
      });
      expect(await svc.holdAllowed(p.id, "ntwrk")).toBe(false);
      expect(await meta.holders(50, now + 1000)).toEqual([{ personId: p.id, app: "ntwrk" }]);
      const swept = await svc.sweep();
      expect(swept.erased).toBe(1);
      expect(await meta.list(p.id, "ntwrk")).toHaveLength(0);
      expect(storage.map.size).toBe(0);
    } finally {
      await sql.close();
    }
  }, 60_000);
});
