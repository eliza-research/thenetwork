import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { HOUR, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { APPS } from "../../platform/src/apps.ts";
import { LocalDiskPhotoStorage, PHOTO_CONSENT, type PhotoRater } from "../../platform/src/photos.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { photoReadinessFacetId } from "../service/readiness-coaching.ts";
import { NetworkService } from "../service/service.ts";

const T = 120_000;
// 2026-10-10 06:00 UTC = 02:00 EDT in NYC (inside quiet hours 21:00-09:00)
const T0_NIGHT = Date.UTC(2026, 9, 10, 6);

function minimalJpeg(marker = 0x33): Uint8Array {
  const dqt = [0xff, 0xdb, 0, 4, 0, 0];
  const sos = [0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0, marker, 0x34, 0x56];
  return Uint8Array.from([0xff, 0xd8, ...dqt, ...sos, 0xff, 0xd9]);
}

describe.skipIf(!pgAvailable)("readiness coaching safety, receiving, quiet hours, and delivery accounting (Postgres)", () => {
  let url: string;
  let sql: SQL;
  const tempDirs: string[] = [];

  beforeAll(async () => {
    url = await migratedDb("readiness_coaching_hardening");
    sql = new SQL({ url, max: 4 });
  }, T);

  afterAll(async () => {
    await sql?.close();
    if (url) await dropDb(url);
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  });

  test("excludes receiving and quarantined members, respects quiet hours, ignores expired photo_readiness facets, and does not count failed sends", async () => {
    const dir = mkdtempSync(join(tmpdir(), "readiness-hardening-"));
    tempDirs.push(dir);
    const clock = new SimClock(T0_NIGHT);
    const readinessRater: PhotoRater = {
      id: "fake-readiness-hardening",
      rate: async () => null,
      rateWithReadiness: async () => ({
        score: null,
        readiness: {
          ready: false,
          usablePhotoCount: 0,
          codes: ["ensure_single_adult_visible"],
          scope: "agent_private",
        },
      }),
    };
    const svc = new NetworkService({
      url,
      clock,
      env: { PLATFORM_ENV: "dev" },
      networks: [{ id: "love:nyc", matchingEnabled: true }],
      devMatching: ["love:nyc"],
      photoStorage: new LocalDiskPhotoStorage(dir),
      photoRater: readinessRater,
      adapter: () => new DryRunAdapter(() => {}),
      notify: false,
      log: () => {},
      publicApi: { otp: { name: "fake", send: async () => ({ code: "123456" }) } },
    });

    try {
      await svc.start();
      const joinLoveWithBadPhoto = async (phone: string, name: string) => {
        const j = await svc.accounts.join(APPS.love, { e164: phone, personId: null }, {
          firstName: name, age: 29, homeCity: "nyc", consent: { sms: true, version: APPS.love.consent.version },
        });
        expect(j.ok).toBe(true);
        const personId = (await svc.accounts.personFor(phone))!.id;
        const membership = (await svc.people.getMembership(personId, "love"))!;
        await svc.people.putMembership({ ...membership, profile: { ...membership.profile, photoConsent: PHOTO_CONSENT.version } });
        const up = await svc.photos.upload(personId, "love", minimalJpeg(0x41), PHOTO_CONSENT.version);
        expect(up.ok).toBe(true);
        return { personId, memberId: membership.memberId };
      };

      const eligible = await joinLoveWithBadPhoto("+12125550801", "Eligible");
      const receiving = await joinLoveWithBadPhoto("+12125550802", "Receiving");
      const quarantined = await joinLoveWithBadPhoto("+12125550803", "Quarantined");
      const expiredDiag = await joinLoveWithBadPhoto("+12125550804", "ExpiredDiag");

      await sql`update network.members set participation_state = 'receiving' where app_id = 'love' and id = ${receiving.memberId}`;
      await svc.accounts.recordSafetyQuarantine(quarantined.personId, "auto_trust_hold", "love", null, T0_NIGHT);

      // Advance 25h -> 2026-10-11 07:00 UTC = 03:00 EDT in NYC (still inside default quiet hours 21:00-09:00)
      clock.advance(25 * HOUR);
      const nowNight = clock.now();
      // Expire the photo_readiness facet for expiredDiag
      await sql`update network.facets set valid_to = ${new Date(nowNight - HOUR)}
        where app_id = 'love' and member_id = ${expiredDiag.memberId} and id = ${photoReadinessFacetId(expiredDiag.memberId)}`;

      const loveRt = svc.runtimeFor("love", "nyc")!;

      // 1. Quarantined member is blocked directly in evaluateMemberReadinessCoaching.
      const qEval = await svc.evaluateMemberReadinessCoaching(loveRt, quarantined.memberId);
      expect(qEval).toEqual({ remedy: null, photoDiagnostic: null, text: null });

      // 2. Expired photo_readiness facet is ignored (diagnostic falls back to default ready/unverified without stale codes).
      const expEval = await svc.evaluateMemberReadinessCoaching(loveRt, expiredDiag.memberId);
      expect(expEval.photoDiagnostic?.codes ?? []).not.toContain("ensure_single_adult_visible");

      // 3. During NYC quiet hours (03:00 EDT), proactive tick sends 0 and does NOT consume the 7-day idempotency key.
      expect(await svc.proactiveReadinessCoachingTick(loveRt, { photoOnly: true })).toBe(0);
      const nightMsgs = await sql`select id from network.messages where app_id = 'love' and type = 'readiness_coaching'`;
      expect(nightMsgs).toHaveLength(0);

      // 4. Advance 10h -> 2026-10-11 17:00 UTC = 13:00 EDT (daytime).
      clock.advance(10 * HOUR);

      // 5. If unitOfWork rejects, delivered must stay 0 (not falsely incremented).
      const origUow = loveRt.unitOfWork.bind(loveRt);
      (loveRt as unknown as { unitOfWork: typeof loveRt.unitOfWork }).unitOfWork = async () => {
        throw new Error("simulated uow failure");
      };
      try {
        expect(await svc.proactiveReadinessCoachingTick(loveRt, { photoOnly: true })).toBe(0);
      } finally {
        (loveRt as unknown as { unitOfWork: typeof loveRt.unitOfWork }).unitOfWork = origUow;
      }

      // 6. On normal daytime tick: receiving and quarantined are excluded; eligible gets the stored diagnostic ("solo shots")
      //    while expiredDiag does NOT receive the expired diagnostic code.
      expect(await svc.proactiveReadinessCoachingTick(loveRt, { photoOnly: true })).toBe(2);
      const sentRows = await sql<{ member_id: string; body: string }[]>`
        select member_id, body from network.messages where app_id = 'love' and type = 'readiness_coaching'`;
      const byMember = new Map(sentRows.map(r => [r.member_id, r.body]));
      expect([...byMember.keys()].sort()).toEqual([eligible.memberId, expiredDiag.memberId].sort());
      expect(byMember.has(receiving.memberId)).toBe(false);
      expect(byMember.has(quarantined.memberId)).toBe(false);
      expect(byMember.get(eligible.memberId)).toContain("solo shots");
      expect(byMember.get(expiredDiag.memberId)).not.toContain("solo shots");
    } finally {
      await svc.close();
    }
  }, T);
});
