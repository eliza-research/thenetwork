import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { DAY, MINUTE, SimClock } from "@thenetwork/core";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { serveHttp, type HttpServer } from "@thenetwork/core/runtime/http";
import { SQL } from "@thenetwork/core/runtime/postgres";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign, svcVerify } from "../../core/src/svc/svc-auth.ts";
import { simulatedPhotoScreen } from "@thenetwork/platform/photo-screen";
import { PHOTO_CONSENT, type PhotoStorage } from "@thenetwork/platform/photos";
import { CloudChannelAdapter } from "../service/cloud-channel.ts";
import { localDay, readPhotoMessage, type ReaderContext } from "../service/photoReference.ts";
import { NetworkService } from "../service/service.ts";
import type { NetworkState } from "../src/network.ts";

const secret = "synthetic-photo-ref-signing-secret-20261214";
const staffToken = "synthetic-photo-ref-safety-token-20261214";
const start = Date.UTC(2026, 10, 22, 17);

describe.skipIf(!pgAvailable)("photoReference end-to-end relay reading on PostgreSQL 16", () => {
  const clock = new SimClock(start);
  const phones = {
    ari: "+12125550401",
    maya: "+12125550402",
  } as const;
  type Who = keyof typeof phones;
  const people: Record<Who, { personId: string; memberId: string }> = {} as never;
  const photoBytes = new Map<string, Uint8Array>();
  const photoStorage: PhotoStorage = {
    kind: "local",
    put: async (k, bytes) => {
      photoBytes.set(k, bytes.slice());
    },
    get: async k => photoBytes.get(k),
    delete: async k => {
      photoBytes.delete(k);
    },
  };

  let url = "";
  let sql: SQL | undefined;
  let service: NetworkService | undefined;
  let server: HttpServer | undefined;
  let cloud: HttpServer | undefined;
  let seq = 0;
  const photoIds: string[] = [];

  const post = async (path: string, body: object, id: string) => {
    const raw = JSON.stringify(body);
    return fetch(new URL(path, server!.url), {
      method: "POST",
      body: raw,
      headers: {
        "content-type": "application/json",
        ...(await svcSign(secret, {
          method: "POST",
          path,
          id,
          body: raw,
          nowS: Math.floor(clock.now() / 1000),
        })),
      },
    });
  };

  const say = async (who: Who, text: string, messageId = `photo-ref-turn-${++seq}`) => {
    clock.advance(MINUTE);
    const request: TurnRequest = {
      channel: "blooio",
      from: phones[who],
      to: null,
      messageId,
      text,
      receivedAt: clock.now(),
      transport: "imessage",
      app: "slop",
    };
    const r = await post(TURN_PATH, request, messageId);
    expect(r.status).toBe(200);
    const body = (await r.json()) as { outcome: string; replies?: string[] };
    return { ...body, reply: (body.replies ?? []).join(" ") };
  };

  const join = async (who: Who, name: string, age: number) => {
    for (const text of [
      "love",
      `${name}, ${age}`,
      "I enjoy hiking and cooking",
      "Saturday afternoons work for me",
      "Small groups are good",
    ]) {
      await say(who, text);
    }
    const person = (await service!.accounts.personFor(phones[who]))!;
    people[who] = {
      personId: person.id,
      memberId: (await service!.people.getMembership(person.id, "love"))!.memberId,
    };
  };

  beforeAll(async () => {
    url = await migratedDb("photo_reference_hardening");
    sql = new SQL({ url, max: 4 });
    cloud = await serveHttp({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async req => {
        const path = new URL(req.url).pathname;
        const raw = await req.text();
        const auth = await svcVerify(secret, {
          method: req.method,
          path,
          headers: req.headers,
          body: raw,
          nowS: Math.floor(clock.now() / 1000),
        });
        expect(auth.ok).toBe(true);
        const input = JSON.parse(raw) as { id: string };
        return Response.json({
          ok: true,
          replayed: false,
          providerMessageIds: [`owned:${input.id}`],
          acceptedAt: new Date(clock.now()).toISOString(),
          history: true,
        });
      },
    });
    service = new NetworkService({
      url,
      clock,
      photoStorage,
      tokens: `safety@love:${staffToken}`,
      consoleToken: staffToken,
      env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: secret },
      networks: [{ id: "love:nyc", matchingEnabled: false }],
      log: () => {},
      relayClassifier: async () => ({ flags: [], source: "clef" as const }),
      photoScreen: simulatedPhotoScreen(() => ({ kind: "answered", riskPerMille: 0 })),
      adapter: (_net, rt) =>
        new CloudChannelAdapter({
          app: rt.app.id,
          clock,
          city: rt.city,
          from: "+12125550400",
          origin: cloud!.url.origin,
          secret,
          env: { PLATFORM_ENV: "dev" },
        }),
    });
    await service.start();
    server = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: req => service!.fetch(req) });
    await join("ari", "Ari", 29);
    await join("maya", "Maya", 29);
    await service.runtimeFor("love")!.unitOfWork(n => {
      const st = n.exportState();
      const now = clock.now();
      const ids = [people.ari.memberId, people.maya.memberId];
      st.opps.push({
        id: "photo-ref-ari-maya",
        origin: "engine",
        kind: "intro",
        category: "social",
        objective: "coffee",
        detail: "coffee",
        participants: ids,
        alternates: [],
        primed: [],
        status: ids.map(id => [id, "yes"]),
        explanations: {},
        stage: "scheduled",
        deadline: now + 60 * DAY,
        createdAt: now,
        score: 0.8,
        generator: "fixture",
        components: {
          fit: 0,
          mutualBenefit: 0,
          warmPath: 0,
          novelty: 0,
          timingFit: 0,
          activationCost: 0,
          interruptionCost: 0,
          load: 0,
          repetition: 0,
          socialRisk: 0,
          confidence: 0,
        },
        exploration: false,
        review: { queuedAt: now, deadline: now + 60 * DAY, decision: "approve", approver: "staff", reviewer: "fixture" },
        sameDay: false,
        contacted: ids,
        reminded: [],
        feedbackFrom: [],
        tags: [],
        replacements: 0,
      } as NetworkState["opps"][number]);
      n.importState(st);
    });
    for (const n of [1, 2, 3]) {
      clock.advance(MINUTE);
      const uploaded = await service.photos.upload(
        people.ari.personId,
        "love",
        Uint8Array.from([255, 216, 255, 218, 0, 2, n, 255, 217]),
        PHOTO_CONSENT.version,
      );
      if (!uploaded.ok) throw new Error(JSON.stringify(uploaded));
      photoIds.push(uploaded.value.id);
    }
  }, 180_000);

  afterAll(async () => {
    await server?.stop(true);
    await service?.close();
    await cloud?.stop(true);
    await sql?.close();
    if (url) await dropDb(url);
  });

  test("disjunctive 'photo 1 or 2' and 'photos 1, 2, or 3' turns ask ChoosePhotos without guessing Photo 1 or creating an offer on YES", async () => {
    const askTwo = await say("ari", "send Maya photo 1 or 2");
    expect(askTwo.outcome).toBe("handled");
    expect(askTwo.reply).toContain("Which one?");
    expect(askTwo.reply).not.toContain("Send Maya photo 1");

    const draftTwo = await service!.photoRelay.draftOf(people.ari.personId, "love");
    expect(draftTwo).toMatchObject({
      purpose: "send",
      shownIds: [photoIds[0], photoIds[1]],
      proposedIds: [],
      listed: true,
    });

    const prematureYes = await say("ari", "yes");
    expect(prematureYes.reply).toContain("Which one?");
    const offersAfterYes = await sql!`
      select id from platform.photo_offers
      where app_id = 'love' and sender_person_id = ${people.ari.personId}::uuid
    `;
    expect(offersAfterYes).toEqual([]);

    await say("ari", "send Maya photo 1 or 2");
    const pickedSecond = await say("ari", "2");
    expect(pickedSecond.reply).toContain("Send Maya photo 2");
    await say("ari", "no");

    const askOxfordOr = await say("ari", "send Maya photos 1, 2, or 3");
    expect(askOxfordOr.reply).toContain("Which one?");
    const draftThree = await service!.photoRelay.draftOf(people.ari.personId, "love");
    expect(draftThree).toMatchObject({
      purpose: "send",
      shownIds: [photoIds[0], photoIds[1], photoIds[2]],
      proposedIds: [],
      listed: true,
    });
    await say("ari", "no");
  }, 120_000);

  test("Oxford-comma conjunctive 'photos 1, 2, and 3' proposes all three photos and 'delete photo 1 or 2' asks which photo to delete", async () => {
    const allThree = await say("ari", "send Maya photos 1, 2, and 3");
    expect(allThree.outcome).toBe("handled");
    expect(allThree.reply).toContain("Send Maya these 3:");
    const sendDraft = await service!.photoRelay.draftOf(people.ari.personId, "love");
    expect(sendDraft).toMatchObject({
      purpose: "send",
      shownIds: [photoIds[0], photoIds[1], photoIds[2]],
      proposedIds: [photoIds[0], photoIds[1], photoIds[2]],
      wantsSet: true,
    });
    await say("ari", "no");

    const deleteEither = await say("ari", "delete photo 1 or 2");
    expect(deleteEither.outcome).toBe("handled");
    expect(deleteEither.reply).toContain("Which one? Reply with the number:");
    const deleteDraft = await service!.photoRelay.draftOf(people.ari.personId, "love");
    expect(deleteDraft).toMatchObject({
      purpose: "delete",
      shownIds: [photoIds[0], photoIds[1]],
      proposedIds: [],
      listed: true,
    });
    await say("ari", "no");
  }, 120_000);
});

describe("photoReference pure date, bitmask, and alternative invariants", () => {
  const baseCtx: ReaderContext = {
    photos: [
      { n: 1, id: "p1", addedAt: Date.UTC(2026, 10, 22, 16), batch: "b1", label: "beach", sharedWith: [] },
      { n: 2, id: "p2", addedAt: Date.UTC(2026, 10, 23, 5, 30), batch: "b2", label: "park", sharedWith: [] },
      { n: 3, id: "p3", addedAt: Date.UTC(2026, 10, 23, 6, 30), batch: "b3", label: "museum", sharedWith: [] },
    ],
    now: Date.UTC(2026, 10, 23, 5, 45),
    timeZone: "America/New_York",
    threads: [{ threadId: "t1", recipientMemberId: "maya", firstName: "Maya" }],
    currentThreadId: "t1",
    draft: null,
  };

  test("localDay and date-reference reading handle blank, invalid, or padded IANA timeZone and non-finite timestamps without throwing RangeError", () => {
    const boundaryMs = Date.UTC(2026, 10, 23, 5, 30);
    expect(localDay(boundaryMs, "")).toEqual({ y: 2026, m: 11, d: 23, n: 20780 });
    expect(localDay(boundaryMs, "   ")).toEqual({ y: 2026, m: 11, d: 23, n: 20780 });
    expect(localDay(boundaryMs, "Invalid/Zone")).toEqual({ y: 2026, m: 11, d: 23, n: 20780 });
    expect(localDay(boundaryMs, " America/Los_Angeles ")).toEqual({ y: 2026, m: 11, d: 22, n: 20779 });

    expect(Number.isNaN(localDay(Number.NaN, "America/New_York").n)).toBe(true);
    expect(Number.isNaN(localDay(Number.POSITIVE_INFINITY, "America/New_York").n)).toBe(true);
    expect(Number.isNaN(localDay(9e15, "America/New_York").n)).toBe(true);

    const invalidZoneReading = readPhotoMessage("send Maya today's photo", {
      ...baseCtx,
      photos: baseCtx.photos.slice(0, 2),
      timeZone: "Invalid/Zone",
    });
    expect(invalidZoneReading).toMatchObject({
      kind: "send",
      result: { pick: "ProposePhotos" },
      numbers: [2],
    });

    const paddedLaReading = readPhotoMessage("send Maya today's photo", {
      ...baseCtx,
      photos: baseCtx.photos.slice(0, 2),
      timeZone: " America/Los_Angeles ",
    });
    expect(paddedLaReading).toMatchObject({
      kind: "send",
      result: { pick: "ChoosePhotos" },
      numbers: [1, 2],
    });

    const nanTimeReading = readPhotoMessage("send Maya today's photo", {
      ...baseCtx,
      now: Number.NaN,
      photos: [
        { n: 1, id: "p1", addedAt: Number.NaN, batch: "b1", label: "beach", sharedWith: [] },
        { n: 2, id: "p2", addedAt: 9e15, batch: "b2", label: "park", sharedWith: [] },
      ],
    });
    expect(nanTimeReading).toMatchObject({
      kind: "send",
      result: { pick: "NoMatchingPhoto" },
    });
  });

  test("duplicate or out-of-range photo slots and duplicate draft.shown entries use bitwise OR and deduplicated slot counts without shifting bits", () => {
    const duplicateSlotCtx: ReaderContext = {
      ...baseCtx,
      photos: [
        { n: 1, id: "p1", addedAt: 1000, batch: "b1", label: "beach", sharedWith: [] },
        { n: 1, id: "p1-dup", addedAt: 1000, batch: "b1", label: "beach", sharedWith: [] },
        { n: 2, id: "p2", addedAt: 2000, batch: "b2", label: "park", sharedWith: [] },
      ],
    };
    expect(readPhotoMessage("send Maya the beach one", duplicateSlotCtx)).toMatchObject({
      kind: "send",
      result: { pick: "ProposePhotos" },
      numbers: [1],
    });

    const singleValidPlusOutOfRangeCtx: ReaderContext = {
      ...baseCtx,
      photos: [
        { n: 1, id: "p1", addedAt: 1000, batch: "b1", label: "beach", sharedWith: [] },
        { n: 7, id: "p7", addedAt: 2000, batch: "b2", label: "extra", sharedWith: [] },
      ],
    };
    expect(readPhotoMessage("send Maya all my photos", singleValidPlusOutOfRangeCtx)).toMatchObject({
      kind: "send",
      result: { pick: "ProposePhotos" },
      numbers: [1],
    });

    const duplicateDraftShownCtx: ReaderContext = {
      ...baseCtx,
      draft: {
        recipientMemberId: "maya",
        shown: [1, 1],
        proposed: [],
        wantsSet: false,
        listed: true,
      },
    };
    expect(readPhotoMessage("the middle one", duplicateDraftShownCtx)).toMatchObject({
      kind: "draft",
      hasReference: true,
      result: { pick: "ProposePhotos" },
      numbers: [1],
    });
  });

  test("disjunctive 'or' number lists never guess Photo 1, out-of-range multi-part references return NoMatchingPhoto, and Oxford-comma 'and' lists keep all slots", () => {
    for (const phrase of [
      "send Maya photo 1 or 2",
      "send Maya #1 or 2",
      "send Maya #1 or #2",
    ]) {
      expect(readPhotoMessage(phrase, baseCtx), phrase).toMatchObject({
        kind: "send",
        result: { pick: "ChoosePhotos" },
        numbers: [1, 2],
        wantsSet: false,
      });
    }

    for (const phrase of [
      "send Maya photos 1, 2 or 3",
      "send Maya photos 1, 2, or 3",
    ]) {
      expect(readPhotoMessage(phrase, baseCtx), phrase).toMatchObject({
        kind: "send",
        result: { pick: "ChoosePhotos" },
        numbers: [1, 2, 3],
        wantsSet: false,
      });
    }

    expect(readPhotoMessage("send Maya photos 1, 2, and 3", baseCtx)).toMatchObject({
      kind: "send",
      result: { pick: "ProposePhotos" },
      numbers: [1, 2, 3],
      wantsSet: true,
    });

    expect(readPhotoMessage("send Maya photo 1 or 9", baseCtx)).toMatchObject({
      kind: "send",
      result: { pick: "NoMatchingPhoto" },
    });
    expect(readPhotoMessage("send Maya photo 1 and photo 9", baseCtx)).toMatchObject({
      kind: "send",
      result: { pick: "NoMatchingPhoto" },
    });

    expect(readPhotoMessage("delete photo 1 or 2", baseCtx)).toMatchObject({
      kind: "delete",
      result: { pick: "ChoosePhotos" },
      numbers: [1, 2],
    });
    expect(readPhotoMessage("delete photo 1 or", baseCtx)).toEqual({ kind: "none" });
    expect(readPhotoMessage("delete photo 1 or photo 2 or", baseCtx)).toEqual({ kind: "none" });
  });
});
