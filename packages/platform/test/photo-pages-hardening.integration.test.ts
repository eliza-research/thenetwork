import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { APPS } from "../src/apps.ts";
import { PgPeopleStore } from "../src/pg-store.ts";
import { PHOTO_PAGE_API, PHOTO_PAGE_COOKIE, PhotoPages } from "../src/photo-pages.ts";
import {
  PHOTO_RELAY_TIME_ZONE,
  PgPhotoRelayStore,
  PhotoRelayService,
  photoDay,
  type PhotoPageLink,
} from "../src/photo-relay.ts";
import { simulatedPhotoScreen } from "../src/photo-screen.ts";
import { LocalDiskPhotoStorage, PHOTO_CONSENT, PgPhotoStore, PhotoService } from "../src/photos.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";

const jpeg = (tag: number) => Uint8Array.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x03, tag, tag, 0xff, 0xd9]);

describe.skipIf(!pgAvailable)("PhotoPages PostgreSQL 16 cookie scanning, timeZone resilience, and route prefix hardening", () => {
  let url = "";
  let sql: SQL | undefined;
  let people: PgPeopleStore | undefined;
  let dir = "";
  let seq = 0;

  beforeAll(async () => {
    url = await migratedDb("photo_pages_hardening");
    sql = new SQL({ url, max: 6 });
    people = new PgPeopleStore(url);
    dir = mkdtempSync(join(tmpdir(), "photo-pages-hardening-"));
  }, 120_000);

  afterAll(async () => {
    await people?.close();
    await sql?.close();
    if (url) await dropDb(url);
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  async function setupFixture(zoneGetter: () => string | undefined) {
    const now = Date.UTC(2026, 10, 23, 3, 30);
    const storage = new LocalDiskPhotoStorage(dir);
    const photos = new PhotoService({
      people: people!,
      meta: new PgPhotoStore(sql!),
      storage,
      signingKey: "synthetic-photo-pages-signing-key",
      now: () => now,
      eligible: async () => true,
    });
    const createMember = async (age: number) => {
      const n = ++seq;
      const p = await people!.createPerson({
        id: crypto.randomUUID(),
        e164: `+1212555${String(7100 + n).padStart(4, "0")}`,
        method: "otp_sms",
        at: now,
        lowestAge: age,
      });
      await people!.putMembership({
        app: "love",
        personId: p.id,
        memberId: `love_pp_hard_${process.pid}_${n}`,
        state: "active",
        review: null,
        firstName: `M${n}`,
        profile: {},
        joinedAt: now,
        leftAt: null,
      });
      return p.id;
    };
    const sender = await createMember(29);
    const recipient = await createMember(31);
    const ids: string[] = [];
    for (const tag of [1, 2]) {
      const uploaded = await photos.upload(sender, "love", jpeg(tag), PHOTO_CONSENT.version);
      if (!uploaded.ok) throw new Error(uploaded.reason);
      ids.push(uploaded.value.id);
    }
    const relay = new PhotoRelayService({
      store: new PgPhotoRelayStore(sql!),
      photos,
      sql: sql!,
      signingKey: "synthetic-photo-pages-signing-key",
      hashKey: "synthetic-photo-pages-hash-key",
      now: () => now,
      screen: simulatedPhotoScreen(() => ({ kind: "answered", riskPerMille: 0 })),
      origin: app => `https://${APPS[app].domain}`,
      authorize: async ({ threadId, senderPersonId }) =>
        threadId === "thread_hardening" && senderPersonId === sender
          ? {
              senderPersonId: sender,
              recipientPersonId: recipient,
              senderMemberId: "member_sender",
              recipientMemberId: "member_recipient",
            }
          : undefined,
      threads: async () => [{ id: "thread_hardening", label: "Robin" }],
    });
    const pages = new PhotoPages({
      sql: sql!,
      relay,
      photos,
      timeZoneOf: async () => zoneGetter(),
      actions: {
        consent: async () => ({ state: "offered" }),
        takeBack: async () => ({ state: "taken_back" }),
        report: async (recipientPersonId, _app, offerId) =>
          (await sql!.begin(tx => relay.report(tx, offerId, recipientPersonId))) ? { filed: false } : undefined,
      },
    });
    const createDraft = () =>
      sql!.begin(tx =>
        relay.saveDraft(tx, {
          personId: sender,
          app: "love",
          purpose: "send",
          threadId: "thread_hardening",
          recipientMemberId: "member_recipient",
          shownIds: ids,
          proposedIds: [ids[0]!],
          wantsSet: false,
          listed: false,
          prompt: { via: "send" },
        }),
      );
    const tokenOf = (linkUrl: string) => new URL(linkUrl).hash.slice(1);
    return { now, sender, relay, pages, createDraft, tokenOf };
  }

  test("duplicate Cookie entries with a leading empty or stale __Host-photo-page token still authenticate bound open, image, and answer calls", async () => {
    const f = await setupFixture(() => PHOTO_RELAY_TIME_ZONE);
    const draft = await f.createDraft();
    const token = f.tokenOf(draft.link!);
    const existingValidCookie = "A".repeat(43);

    const openRes = await f.pages.route(
      new Request(`https://${APPS.love.domain}/api/photos/page/open`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-photo-page-purpose": "check",
          cookie: `${PHOTO_PAGE_COOKIE}=; ${PHOTO_PAGE_COOKIE}=stale; ${PHOTO_PAGE_COOKIE}=${existingValidCookie}`,
        },
        body: JSON.stringify({ token }),
      }),
      `${PHOTO_PAGE_API}open`,
      "love",
    );
    expect(openRes.status).toBe(200);
    expect(openRes.headers.get("set-cookie")).toBeNull();

    const storedLink = await f.relay.pageLink(token);
    expect(storedLink?.deviceHash).toBe(f.relay.deviceId(existingValidCookie));

    const otherValidCookie = "B".repeat(43);
    const imgRes = await f.pages.route(
      new Request(`https://${APPS.love.domain}/api/photos/page/image`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-photo-page-purpose": "check",
          cookie: `${PHOTO_PAGE_COOKIE}=${otherValidCookie}; ${PHOTO_PAGE_COOKIE}=${existingValidCookie}`,
        },
        body: JSON.stringify({ token, n: 1 }),
      }),
      `${PHOTO_PAGE_API}image`,
      "love",
    );
    expect(imgRes.status).toBe(200);
    expect(imgRes.headers.get("content-type")).toBe("image/jpeg");

    const cancelRes = await f.pages.route(
      new Request(`https://${APPS.love.domain}/api/photos/page/answer`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-photo-page-purpose": "check",
          cookie: `${PHOTO_PAGE_COOKIE}=; ${PHOTO_PAGE_COOKIE}=${existingValidCookie}`,
        },
        body: JSON.stringify({ token, revision: 1, answer: "cancel" }),
      }),
      `${PHOTO_PAGE_API}answer`,
      "love",
    );
    expect(cancelRes.status).toBe(200);
    expect(await cancelRes.json()).toEqual({ ok: true, state: "cancelled" });
  }, 90_000);

  test("check and mine page opens trim valid IANA zones, fall back cleanly on blank or invalid zones, and reject non-PHOTO_PAGE_API paths", async () => {
    let zone: string | undefined = "";
    const f = await setupFixture(() => zone);
    const draft = await f.createDraft();
    const checkToken = f.tokenOf(draft.link!);
    const browserCookie = "C".repeat(43);

    const wrongPrefixRes = await f.pages.route(
      new Request(`https://${APPS.love.domain}/api/other/route/open`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-photo-page-purpose": "check",
          cookie: `${PHOTO_PAGE_COOKIE}=${browserCookie}`,
        },
        body: JSON.stringify({ token: checkToken }),
      }),
      "/api/other/route/open",
      "love",
    );
    expect(wrongPrefixRes.status).toBe(404);
    expect(await wrongPrefixRes.json()).toEqual({ ok: false, error: "not_found" });
    expect((await f.relay.pageLink(checkToken))?.deviceHash).toBeNull();

    for (const [candidateZone, expectedZone] of [
      ["", PHOTO_RELAY_TIME_ZONE],
      ["   ", PHOTO_RELAY_TIME_ZONE],
      ["Invalid/TimeZone", PHOTO_RELAY_TIME_ZONE],
      [" America/Los_Angeles ", "America/Los_Angeles"],
    ] as const) {
      zone = candidateZone;
      const openCheck = await f.pages.route(
        new Request(`https://${APPS.love.domain}/api/photos/page/open`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-photo-page-purpose": "check",
            cookie: `${PHOTO_PAGE_COOKIE}=${browserCookie}`,
          },
          body: JSON.stringify({ token: checkToken }),
        }),
        `${PHOTO_PAGE_API}open/`,
        "love",
      );
      expect(openCheck.status, candidateZone).toBe(200);
      const body = (await openCheck.json()) as { photos: { addedOn: string }[] };
      expect(body.photos[0]?.addedOn, candidateZone).toBe(photoDay(f.now, expectedZone));
    }

    zone = "Invalid/TimeZone";
    const mineUrl = await f.relay.mineLink(f.sender, "love");
    const mineToken = f.tokenOf(mineUrl!);
    const openMine = await f.pages.route(
      new Request(`https://${APPS.love.domain}/api/photos/page/open`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-photo-page-purpose": "mine",
          cookie: `${PHOTO_PAGE_COOKIE}=${browserCookie}`,
        },
        body: JSON.stringify({ token: mineToken }),
      }),
      `${PHOTO_PAGE_API}open`,
      "love",
    );
    expect(openMine.status).toBe(200);
    const mineBody = (await openMine.json()) as { photos: { addedOn: string }[] };
    expect(mineBody.photos[0]?.addedOn).toBe(photoDay(f.now, PHOTO_RELAY_TIME_ZONE));
  }, 90_000);
});

describe("PhotoPages pure in-memory route prefix, cookie scanning, and timeZone fallback invariants", () => {
  const at = Date.UTC(2026, 10, 23, 3, 30);
  const hashDevice = (cookie: string) => createHash("sha256").update(cookie).digest("hex");

  function createInMemoryPages(timeZoneValue: string | undefined, initialDeviceCookie: string | null = null) {
    let storedLink: PhotoPageLink = {
      id: "link_1",
      app: "love",
      purpose: "check",
      personId: "person_1",
      draftId: "draft_1",
      draftRevision: 1,
      offerId: null,
      issuedAt: at,
      expiresAt: at + 900_000,
      deviceHash: initialDeviceCookie ? hashDevice(initialDeviceCookie) : null,
      viewItemIds: null,
    };
    const sqlStub = {
      begin: async <T>(fn: (tx: unknown) => Promise<T>) => fn(sqlStub),
    } as unknown as SQL;
    const relayStub = {
      pageLink: async (tok: string) => (tok === "tok_check" ? storedLink : undefined),
      deviceId: hashDevice,
      draftOf: async () => ({
        id: "draft_1",
        revision: 1,
        purpose: "send" as const,
        recipientMemberId: "member_2",
        proposedIds: ["ph_1"],
        photoSetSha: "sha_1",
      }),
      linkLive: (link: PhotoPageLink, deviceHash: string | null, sameRevision: boolean) =>
        sameRevision && (link.deviceHash === null || link.deviceHash === deviceHash),
      lockLink: async () => storedLink,
      bindDevice: async (_tx: unknown, _id: string, deviceHash: string) => {
        if (storedLink.deviceHash !== null) return false;
        storedLink = { ...storedLink, deviceHash };
        return true;
      },
      slots: async () => [{ id: "ph_1", n: 1, label: "beach", addedAt: at, heldBy: [] as string[], sharedWith: [] as string[] }],
      firstName: async () => "Maya",
      holdings: async (_personId: string, _app: string, zone: string) => [
        { n: 1, label: "beach", addedOn: photoDay(at, zone), access: [] },
      ],
    } as unknown as PhotoRelayService;
    const photosStub = {
      mayTake: async () => undefined,
    } as unknown as PhotoService;
    const pages = new PhotoPages({
      sql: sqlStub,
      relay: relayStub,
      photos: photosStub,
      timeZoneOf: async () => timeZoneValue,
      actions: {
        consent: async () => ({ state: "offered" }),
        takeBack: async () => ({ state: "taken_back" }),
        report: async () => ({ filed: true }),
      },
    });
    return { pages, getLink: () => storedLink };
  }

  test("route rejects 17-character non-PHOTO_PAGE_API prefixes without binding the link and accepts trailing slashes on PHOTO_PAGE_API actions", async () => {
    const { pages, getLink } = createInMemoryPages(PHOTO_RELAY_TIME_ZONE);
    const bogus = await pages.route(
      new Request("https://thenetwork.ai/api/other/route/open", {
        method: "POST",
        headers: { "content-type": "application/json", "x-photo-page-purpose": "check" },
        body: JSON.stringify({ token: "tok_check" }),
      }),
      "/api/other/route/open",
      "love",
    );
    expect(bogus.status).toBe(404);
    expect(await bogus.json()).toEqual({ ok: false, error: "not_found" });
    expect(getLink().deviceHash).toBeNull();

    const trailing = await pages.route(
      new Request("https://thenetwork.ai/api/photos/page/open/", {
        method: "POST",
        headers: { "content-type": "application/json", "x-photo-page-purpose": "check" },
        body: JSON.stringify({ token: "tok_check" }),
      }),
      "/api/photos/page/open/",
      "love",
    );
    expect(trailing.status).toBe(200);
    expect(getLink().deviceHash).not.toBeNull();
  });

  test("cookie scanning skips malformed or unbound __Host-photo-page entries to match the valid bound browser cookie", async () => {
    const boundCookie = "D".repeat(43);
    const otherCookie = "E".repeat(43);
    const { pages } = createInMemoryPages(PHOTO_RELAY_TIME_ZONE, boundCookie);

    for (const cookieHeader of [
      `${PHOTO_PAGE_COOKIE}=; ${PHOTO_PAGE_COOKIE}=${boundCookie}`,
      `${PHOTO_PAGE_COOKIE}=malformed; ${PHOTO_PAGE_COOKIE}=${boundCookie}`,
      `${PHOTO_PAGE_COOKIE}=${otherCookie}; ${PHOTO_PAGE_COOKIE}=${boundCookie}`,
    ]) {
      const res = await pages.route(
        new Request("https://thenetwork.ai/api/photos/page/open", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-photo-page-purpose": "check",
            cookie: cookieHeader,
          },
          body: JSON.stringify({ token: "tok_check" }),
        }),
        `${PHOTO_PAGE_API}open`,
        "love",
      );
      expect(res.status, cookieHeader).toBe(200);
    }
  });

  test("timeZone trims padded IANA zones and falls back to PHOTO_RELAY_TIME_ZONE on blank or unrecognised timeZoneOf values", async () => {
    for (const [rawZone, expectedDay] of [
      ["", "2026-11-22"],
      ["   ", "2026-11-22"],
      ["Not/AZone", "2026-11-22"],
      [" UTC ", "2026-11-23"],
    ] as const) {
      const { pages } = createInMemoryPages(rawZone);
      const res = await pages.route(
        new Request("https://thenetwork.ai/api/photos/page/open", {
          method: "POST",
          headers: { "content-type": "application/json", "x-photo-page-purpose": "check" },
          body: JSON.stringify({ token: "tok_check" }),
        }),
        `${PHOTO_PAGE_API}open`,
        "love",
      );
      expect(res.status, rawZone).toBe(200);
      const body = (await res.json()) as { photos: { addedOn: string }[] };
      expect(body.photos[0]?.addedOn, rawZone).toBe(expectedDay);
    }
  });
});
