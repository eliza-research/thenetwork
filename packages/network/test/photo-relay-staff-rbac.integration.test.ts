import { afterEach, describe, expect, test } from "vitest";
import { DAY, HOUR, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { APPS } from "../../platform/src/apps.ts";
import { PHOTO_CONSENT, type PhotoStorage } from "../../platform/src/photos.ts";
import { PHOTO_SEND_NOTICE } from "../../platform/src/photo-relay.ts";
import { simulatedPhotoScreen } from "../../platform/src/photo-screen.ts";
import { NetworkService } from "../service/service.ts";
import type { NetworkState } from "../src/network.ts";

describe.skipIf(!pgAvailable)("staff photo-relay endpoints enforce app-scoped safety role", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  test("a token with admin@love and safety@friendship cannot preview, release, or reject held love relay photos", async () => {
    const url = await migratedDb("photo_relay_staff_rbac");
    const sql = new SQL({ url, max: 4 });
    const clock = new SimClock(Date.UTC(2026, 10, 22, 17, 0));
    const photoBytes = new Map<string, Uint8Array>();
    const photoStorage: PhotoStorage = {
      kind: "local",
      put: async (k, bytes) => { photoBytes.set(k, bytes.slice()); },
      get: async k => photoBytes.get(k),
      delete: async k => { photoBytes.delete(k); },
    };

    const crossAppToken = "synthetic-cross-app-admin-love-safety-friendship-token";
    const loveSafetyToken = "synthetic-love-safety-token-20261223";

    const service = new NetworkService({
      url,
      clock,
      photoStorage,
      // Single token holds admin@love + safety@friendship (NO safety@love).
      // Second token legitimately holds safety@love.
      tokens: `admin@love:${crossAppToken},safety@friendship:${crossAppToken},safety@love:${loveSafetyToken}`,
      env: { PLATFORM_ENV: "dev", CLEF_RATINGS: "off" },
      networks: [
        { id: "love:nyc", matchingEnabled: false },
        { id: "friendship:nyc", matchingEnabled: false },
      ],
      log: () => {},
      photoScreen: simulatedPhotoScreen(() => ({ kind: "answered", riskPerMille: 800 })),
    });

    cleanups.push(async () => {
      await service.close();
      await sql.close();
      await dropDb(url);
    });

    await service.start();

    const joinLove = async (phone: string, firstName: string) => {
      const joined = await service.accounts.join(APPS.love, { e164: phone, personId: null }, {
        firstName,
        age: 29,
        homeCity: "nyc",
        consent: { sms: true, wording: APPS.love.consent.text },
      });
      if (!joined.ok) throw new Error(`join failed: ${joined.error}`);
      return joined.membership;
    };

    const ari = await joinLove("+12125550811", "Ari");
    const maya = await joinLove("+12125550812", "Maya");

    // Seed an active scheduled love match between Ari and Maya so PhotoRelayService.current() accepts the thread.
    const loveRt = service.runtimeFor("love")!;
    const threadId = "love-photo-rbac-thread";
    await loveRt.unitOfWork(n => {
      const st = n.exportState();
      const now = clock.now();
      const ids = [ari.memberId, maya.memberId];
      st.opps.push({
        id: threadId,
        origin: "engine",
        kind: "intro",
        category: "romantic",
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
          fit: 0, mutualBenefit: 0, warmPath: 0, novelty: 0, timingFit: 0,
          activationCost: 0, interruptionCost: 0, load: 0, repetition: 0, socialRisk: 0, confidence: 0,
        },
        exploration: false,
        review: { queuedAt: now, deadline: now + 60 * DAY, decision: "approve", approver: "staff", reviewer: "fixture" },
        sameDay: false,
        contacted: ids,
        reminded: [],
        feedbackFrom: [],
        tags: [],
        replacements: 0,
      } as unknown as NetworkState["opps"][number]);
      n.importState(st);
    });

    // Upload two JPEG photos for Ari and insert two pending (held for safety review) photo_relay_items on love.
    const jpeg1 = Uint8Array.from([255, 216, 255, 218, 0, 2, 1, 255, 217]);
    const jpeg2 = Uint8Array.from([255, 216, 255, 218, 0, 2, 2, 255, 217]);
    const up1 = await service.photos.upload(ari.personId, "love", jpeg1, PHOTO_CONSENT.version);
    const up2 = await service.photos.upload(ari.personId, "love", jpeg2, PHOTO_CONSENT.version);
    if (!up1.ok || !up2.ok) throw new Error("photo upload failed");

    const now = clock.now();
    const expiresAt = now + 24 * HOUR;
    const offerId = "pof_00000000000000000000000000000001";
    const item1 = "pri_00000000000000000000000000000001";
    const item2 = "pri_00000000000000000000000000000002";
    const photoRows = await sql<{ id: string; sha256: string; bytes: number }[]>`
      select id, sha256, bytes from platform.photos where id in (${up1.value.id}, ${up2.value.id})`;
    const byPhotoId = new Map(photoRows.map(r => [r.id, r]));
    const meta1 = byPhotoId.get(up1.value.id)!;
    const meta2 = byPhotoId.get(up2.value.id)!;
    await sql`insert into platform.photo_offers (
        id, request_key, app_id, thread_id, sender_person_id, recipient_person_id,
        sender_member_id, recipient_member_id, photo_ids, photo_sha256, photo_count,
        consent_id, consented_at, policy_version, phase, answer_by,
        created_at, changed_at, checked_at
      ) values (
        ${offerId}, 'req_rbac_test_1', 'love', ${threadId}, ${ari.personId}::uuid, ${maya.personId}::uuid,
        ${ari.memberId}, ${maya.memberId}, ${sql.array([up1.value.id, up2.value.id], "TEXT")},
        ${sql.array([meta1.sha256, meta2.sha256], "TEXT")}, 2,
        'poc_00000000000000000000000000000001', ${new Date(now)}, ${PHOTO_SEND_NOTICE.version},
        'reviewing', ${new Date(expiresAt)}, ${new Date(now)}, ${new Date(now)}, ${new Date(now)}
      )`;
    for (const [id, photoId, consentId] of [
      [item1, up1.value.id, "prc_00000000000000000000000000000001"],
      [item2, up2.value.id, "prc_00000000000000000000000000000002"],
    ] as const) {
      const meta = byPhotoId.get(photoId)!;
      await sql`insert into platform.photo_relay_items (
          id, app_id, thread_id, sender_person_id, recipient_person_id, sender_member_id, recipient_member_id,
          photo_id, content_sha256, content_type, content_bytes, consent_id,
          consented_at, expires_at, policy_version, policy_notice, notice, state, screen_attempts, screen_at, offer_id
        ) values (
          ${id}, 'love', ${threadId}, ${ari.personId}::uuid, ${maya.personId}::uuid, ${ari.memberId}, ${maya.memberId},
          ${photoId}, ${meta.sha256}, 'image/jpeg', ${meta.bytes}, ${consentId},
          ${new Date(now)}, ${new Date(expiresAt)}, ${PHOTO_SEND_NOTICE.version}, ${PHOTO_SEND_NOTICE.text},
          ${PHOTO_SEND_NOTICE.text}, 'pending', 1, null, ${offerId}
        )`;
    }

    const req = (path: string, token: string, method = "GET", body?: object) =>
      service.fetch(
        new Request(`http://service${path}`, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            ...(body ? { "content-type": "application/json" } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        }),
      );

    // 1. Cross-app caller (admin@love + safety@friendship, NO safety@love) must be denied photo preview.
    const badPreview = await req(`/apps/love/staff/relay/${item1}/photo`, crossAppToken);
    expect(badPreview.status).toBe(403);
    expect(badPreview.headers.get("x-network-photo-review-token")).toBeNull();

    // 2. Cross-app caller must be denied release and reject on love, leaving both items pending.
    const badRelease = await req(`/apps/love/staff/relay/${item1}/release`, crossAppToken, "POST", {
      note: "cross-app release attempt",
      photoReviewToken: "forged",
    });
    expect(badRelease.status).toBe(403);

    const badReject = await req(`/apps/love/staff/relay/${item2}/reject`, crossAppToken, "POST", {
      note: "cross-app reject attempt",
    });
    expect(badReject.status).toBe(403);

    const stillHeld = await sql<{ id: string; state: string }[]>`
      select id, state from platform.photo_relay_items where id in (${item1}, ${item2}) order by id`;
    expect(stillHeld).toEqual([
      { id: item1, state: "pending" },
      { id: item2, state: "pending" },
    ]);

    // 3. Legitimate safety@love reviewer can preview, release item1, and reject item2.
    const goodPreview = await req(`/apps/love/staff/relay/${item1}/photo`, loveSafetyToken);
    expect(goodPreview.status).toBe(200);
    const reviewToken = goodPreview.headers.get("x-network-photo-review-token");
    expect(reviewToken).toBeTruthy();

    const goodRelease = await req(`/apps/love/staff/relay/${item1}/release`, loveSafetyToken, "POST", {
      note: "verified safe by love safety reviewer",
      photoReviewToken: reviewToken,
    });
    expect(goodRelease.status).toBe(200);
    expect(await goodRelease.json()).toMatchObject({ ok: true });

    const goodReject = await req(`/apps/love/staff/relay/${item2}/reject`, loveSafetyToken, "POST", {
      note: "rejected by love safety reviewer",
    });
    expect(goodReject.status).toBe(200);
    expect(await goodReject.json()).toMatchObject({ ok: true });

    const finalStates = await sql<{ id: string; state: string }[]>`
      select id, state from platform.photo_relay_items where id in (${item1}, ${item2}) order by id`;
    expect(finalStates).toEqual([
      { id: item1, state: "approved" },
      { id: item2, state: "rejected" },
    ]);
  }, 60_000);
});
