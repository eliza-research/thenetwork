import { afterAll, describe, expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { simulatedServiceJudge } from "../../engine/src/reviewJudge.ts";
import { APPS } from "../../platform/src/apps.ts";
import { PHOTO_CONSENT, type PhotoStorage } from "../../platform/src/photos.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { NetworkService } from "../service/service.ts";

const T = 60_000;
const NOW = Date.UTC(2026, 11, 22, 12, 0, 0);

function minimalJpeg(): Uint8Array {
  const dqt = [0xff, 0xdb, 0, 4, 0, 0];
  const sos = [0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0, 0x12, 0x34, 0x56];
  return Uint8Array.from([0xff, 0xd8, ...dqt, ...sos, 0xff, 0xd9]);
}

function makeMemoryPhotoStorage(): PhotoStorage & { map: Map<string, Uint8Array> } {
  const map = new Map<string, Uint8Array>();
  return {
    kind: "local",
    map,
    async put(key, bytes) {
      map.set(key, new Uint8Array(bytes));
    },
    async get(key) {
      return map.get(key);
    },
    async delete(key) {
      map.delete(key);
    },
  };
}

const dbs: string[] = [];
afterAll(async () => {
  for (const url of dbs) await dropDb(url);
});

describe.skipIf(!pgAvailable)("recordWorkEmailSafetySignal consent-ledger, cross-app minor cleanup, and cache invalidation", () => {
  test("underage work-email signal records global consent opt-out, purges love photos/ratings/work-modes/domains, and invalidates love snapshot cache immediately", async () => {
    const dbUrl = await migratedDb("work_email_underage_cleanup");
    dbs.push(dbUrl);
    const clock = new SimClock(NOW);
    const storage = makeMemoryPhotoStorage();
    const svc = new NetworkService({
      url: dbUrl,
      clock,
      env: { PLATFORM_ENV: "dev" },
      networks: [{ id: "career:nyc" }, { id: "love:nyc" }],
      photoStorage: storage,
      reviewJudge: simulatedServiceJudge({ exceptions: true }),
      notify: false,
      log: () => {},
    });
    await svc.start();
    try {
      const e164 = "+12125550291";
      const careerJoin = await svc.accounts.join(APPS.career, { e164, personId: null }, {
        firstName: "Alex", age: 27, homeCity: "nyc", consent: { sms: true, wording: APPS.career.consent.text },
      });
      expect(careerJoin.ok).toBe(true);
      if (!careerJoin.ok) return;
      const personId = careerJoin.membership.personId;
      const careerMemberId = careerJoin.membership.memberId;

      const loveJoin = await svc.accounts.join(APPS.love, { e164, personId }, {
        firstName: "Alex", age: 27, homeCity: "nyc", consent: { sms: true, wording: APPS.love.consent.text },
      });
      expect(loveJoin.ok).toBe(true);
      if (!loveJoin.ok) return;
      const loveMemberId = loveJoin.membership.memberId;

      const careerRt = svc.runtimeFor("career")!;
      const loveRt = svc.runtimeFor("love")!;

      // Bind work email on career and verified adult + photo + appearance rating on love.
      await careerRt.scoped(async tx => {
        await tx`insert into network.channel_identities (app_id, member_id, channel, address, is_primary)
          values ('career', ${careerMemberId}, 'email', 'alex@example.com', true)
          on conflict do nothing`;
      });
      await careerRt.identities();

      await loveRt.scoped(async tx => {
        await tx`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from)
          values
            ('love', ${`${loveMemberId}:verify:age:pass`}, ${loveMemberId}, 'fact', 'Age verified', ${tx.array(["verify:age:pass"], "TEXT")}, 'agent_private', 'vouched', 'stripe_identity', 1, 'confirmed', ${new Date(NOW)}),
            ('love', ${`${loveMemberId}:appearance`}, ${loveMemberId}, 'fact', 'Rated', ${tx.array(["appearance:tier:high"], "TEXT")}, 'agent_private', 'inferred', 'photo_rater', 0.9, 'confirmed', ${new Date(NOW)})`;
      });
      loveRt.invalidateSnapshotCache();

      const uploaded = await svc.photos.upload(personId, "love", minimalJpeg(), PHOTO_CONSENT.version);
      expect(uploaded.ok).toBe(true);
      expect(await svc.photos.list(personId, "love")).toHaveLength(1);
      expect(storage.map.size).toBe(1);

      await svc.people.setWorkModes({
        personId,
        modes: { jobsOffering: true, jobsSeeking: false },
        at: NOW,
      });
      await svc.people.setMemberDomain({ personId, domain: "love", enabled: true, source: "test", at: NOW });
      await svc.people.setMemberDomain({ personId, domain: "career", enabled: true, source: "test", at: NOW });

      // Warm love runtime snapshot cache before delivering the underage work-email signal.
      const beforeSignal = await loveRt.readState(n => n.ageInDoubt(loveMemberId));
      expect(beforeSignal).toBe(false);
      expect(await svc.accounts.optedIn("career", e164)).toBe(true);
      expect(await svc.accounts.optedIn("love", e164)).toBe(true);

      const res = await svc.recordWorkEmailSafetySignal({
        kind: "underage",
        email: "alex@example.com",
        reason: "recipient_stated_underage",
      });
      expect(res.ok).toBe(true);
      expect(res.minorSignalPersisted).toBe(true);
      expect(res.suppressedMembers).toBe(1);

      // 1. Consent ledger records a global opt-out covering both career and love.
      expect(await svc.accounts.optedIn("career", e164)).toBe(false);
      expect(await svc.accounts.optedIn("love", e164)).toBe(false);

      // 2. Cross-app minor cleanup removes Love photos, ratings, work modes, and disables adult domains.
      expect(await svc.photos.list(personId, "love")).toHaveLength(0);
      expect(storage.map.size).toBe(0);
      const remainingRatings = await loveRt.scoped(tx => tx<{ id: string }[]>`
        select id from network.facets
        where app_id = 'love' and member_id = ${loveMemberId} and id = ${`${loveMemberId}:appearance`}
      `);
      expect(remainingRatings).toHaveLength(0);
      expect(await svc.people.getWorkModes(personId)).toBeUndefined();

      const domains = await svc.people.listMemberDomains(personId);
      expect(domains.find(d => d.domain === "love")?.enabled).toBe(false);
      expect(domains.find(d => d.domain === "career")?.enabled).toBe(false);

      // 3. Love runtime snapshot cache was invalidated immediately without waiting for TTL.
      const afterSignal = await loveRt.readState(n => n.ageInDoubt(loveMemberId));
      expect(afterSignal).toBe(true);
    } finally {
      await svc.close();
    }
  }, T);

  test("stop work-email signal records career-scoped consent opt-out while keeping love opted in", async () => {
    const dbUrl = await migratedDb("work_email_stop_consent");
    dbs.push(dbUrl);
    const clock = new SimClock(NOW);
    const svc = new NetworkService({
      url: dbUrl,
      clock,
      env: { PLATFORM_ENV: "dev" },
      networks: [{ id: "career:nyc" }, { id: "love:nyc" }],
      reviewJudge: simulatedServiceJudge({ exceptions: true }),
      notify: false,
      log: () => {},
    });
    await svc.start();
    try {
      const e164 = "+12125550292";
      const careerJoin = await svc.accounts.join(APPS.career, { e164, personId: null }, {
        firstName: "Sam", age: 31, homeCity: "nyc", consent: { sms: true, wording: APPS.career.consent.text },
      });
      expect(careerJoin.ok).toBe(true);
      if (!careerJoin.ok) return;
      const personId = careerJoin.membership.personId;
      const careerMemberId = careerJoin.membership.memberId;

      const loveJoin = await svc.accounts.join(APPS.love, { e164, personId }, {
        firstName: "Sam", age: 31, homeCity: "nyc", consent: { sms: true, wording: APPS.love.consent.text },
      });
      expect(loveJoin.ok).toBe(true);
      if (!loveJoin.ok) return;

      const careerRt = svc.runtimeFor("career")!;
      await careerRt.scoped(async tx => {
        await tx`insert into network.channel_identities (app_id, member_id, channel, address, is_primary)
          values ('career', ${careerMemberId}, 'email', 'sam@example.com', true)
          on conflict do nothing`;
      });
      await careerRt.identities();

      expect(await svc.accounts.optedIn("career", e164)).toBe(true);
      expect(await svc.accounts.optedIn("love", e164)).toBe(true);

      const res = await svc.recordWorkEmailSafetySignal({
        kind: "stop",
        email: "sam@example.com",
        reason: "recipient_unsubscribed",
      });
      expect(res.ok).toBe(true);
      expect(res.minorSignalPersisted).toBe(false);

      expect(await svc.accounts.optedIn("career", e164)).toBe(false);
      expect(await svc.accounts.optedIn("love", e164)).toBe(true);
      expect((await svc.people.getMembership(personId, "career"))?.state).toBe("paused");
      expect((await svc.people.getMembership(personId, "love"))?.state).toBe("active");
    } finally {
      await svc.close();
    }
  }, T);
});
