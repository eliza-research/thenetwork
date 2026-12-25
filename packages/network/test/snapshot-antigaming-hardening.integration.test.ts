import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { DAY, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { APPS } from "../../platform/src/apps.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { loadSnapshot } from "../service/snapshot.ts";

const T = 120_000;
const T0 = Date.UTC(2026, 9, 12, 16);

describe.skipIf(!pgAvailable)("snapshot anti-gaming hardening (Postgres)", () => {
  let url: string;
  let sql: SQL;

  beforeAll(async () => {
    url = await migratedDb("snapshot_antigaming_hardening");
    sql = new SQL({ url, max: 4 });
  }, T);

  afterAll(async () => {
    await sql?.close();
    if (url) await dropDb(url);
  });

  test("preserves Sybil/inviter signals across removed and cross-city peers and validates career:verified facets", async () => {
    const clock = new SimClock(T0);
    const svc = new NetworkService({
      url,
      clock,
      env: { PLATFORM_ENV: "dev" },
      networks: [{ id: "friendship:nyc" }, { id: "friendship:sf" }],
      adapter: () => new DryRunAdapter(() => {}),
      notify: false,
      log: () => {},
      publicApi: { otp: { name: "fake", send: async () => ({ code: "123456" }) } },
    });
    try {
      await svc.start();
      const joinAdult = async (phone: string, name: string, homeCity: "nyc" | "sf") => {
        const res = await svc.accounts.join(APPS.friendship, { e164: phone, personId: null }, {
          firstName: name, age: 30, homeCity, consent: { sms: true, version: APPS.friendship.consent.version },
        });
        expect(res.ok).toBe(true);
        const personId = (await svc.accounts.personFor(phone))!.id;
        const memberId = (await svc.people.getMembership(personId, "friendship"))!.memberId;
        return { personId, memberId };
      };

      // 1. Sybil host in NYC with 2 bad invitees: one banned & removed, one quarantined in SF (different city)
      const sybilHost = await joinAdult("+12125550701", "SybilHost", "nyc");
      const removedBot = await joinAdult("+12125550702", "RemovedBot", "nyc");
      const crossCityBot = await joinAdult("+14155550703", "CrossCityBot", "sf");

      await sql`update network.members set invited_by = ${sybilHost.memberId}, account_status = 'removed' where app_id = 'friendship' and id = ${removedBot.memberId}`;
      await sql`insert into platform.banned_media_hashes (sha256_hex, person_id, banned_at)
        values ('aa00000000000000000000000000000000000000000000000000000000000001', ${removedBot.personId}, ${T0})`;

      await sql`update network.members set invited_by = ${sybilHost.memberId} where app_id = 'friendship' and id = ${crossCityBot.memberId}`;
      await svc.accounts.recordSafetyQuarantine(crossCityBot.personId, "sybil_ring", "friendship", null, T0);

      // 2. Member invited by a banned+removed inviter must NOT receive hasCleanInviter bonus (+10)
      //    and must be flagged as sybilFlagged when paired with a boundary concern.
      const badInviter = await joinAdult("+12125550704", "BadInviter", "nyc");
      const inviteeOfBad = await joinAdult("+12125550705", "InviteeOfBad", "nyc");
      await sql`update network.members set account_status = 'removed' where app_id = 'friendship' and id = ${badInviter.memberId}`;
      await svc.accounts.recordSafetyQuarantine(badInviter.personId, "ban_evasion", "friendship", null, T0);
      await sql`update network.members set invited_by = ${badInviter.memberId} where app_id = 'friendship' and id = ${inviteeOfBad.memberId}`;
      await sql`insert into platform.person_boundary_signals (subject_person_id, subject_phone_hash, reporter_hash, app_id, kind, created_at)
        values (${inviteeOfBad.personId}, 'phone-hash-invitee-of-bad', 'rep-1', 'friendship', 'checkin_concern', ${T0})`;

      // 3. Member invited by an active clean cross-city inviter (SF) still retains hasCleanInviter.
      const cleanSfInviter = await joinAdult("+14155550706", "CleanSF", "sf");
      const inviteeOfClean = await joinAdult("+12125550707", "InviteeOfClean", "nyc");
      await sql`update network.members set invited_by = ${cleanSfInviter.memberId} where app_id = 'friendship' and id = ${inviteeOfClean.memberId}`;
      await sql`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, confidence, status, valid_from)
        values ('friendship', ${`${inviteeOfClean.memberId}:vouched`}, ${inviteeOfClean.memberId}, 'fact', 'engineer', ${sql.array(["work"], "TEXT")}, 'shareable', 'vouched', 0.9, 'confirmed', ${new Date(T0 - DAY)})`;
      await sql`insert into network.feedback (app_id, from_id, about_id, sentiment, at)
        values ('friendship', ${sybilHost.memberId}, ${inviteeOfClean.memberId}, 'positive', ${new Date(T0 - DAY)})`;

      // 4. career:verified must require status='confirmed' and active validity window (valid_to > now).
      const proposedVerified = await joinAdult("+12125550708", "ProposedVer", "nyc");
      const expiredVerified = await joinAdult("+12125550709", "ExpiredVer", "nyc");
      const activeVerified = await joinAdult("+12125550710", "ActiveVer", "nyc");

      for (const m of [proposedVerified, expiredVerified, activeVerified]) {
        await sql`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, confidence, status, valid_from)
          values ('friendship', ${`${m.memberId}:pitch`}, ${m.memberId}, 'fact', 'pitch', ${sql.array(["hv:hype:pitch"], "TEXT")}, 'agent_private', 'inferred', 0.9, 'confirmed', ${new Date(T0 - DAY)})`;
      }
      await sql`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, confidence, status, valid_from)
        values ('friendship', ${`${proposedVerified.memberId}:ver`}, ${proposedVerified.memberId}, 'fact', 'unconfirmed', ${sql.array(["career:verified"], "TEXT")}, 'shareable', 'vouched', 0.9, 'proposed', ${new Date(T0 - DAY)})`;
      await sql`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, confidence, status, valid_from, valid_to)
        values ('friendship', ${`${expiredVerified.memberId}:ver`}, ${expiredVerified.memberId}, 'fact', 'expired', ${sql.array(["career:verified"], "TEXT")}, 'shareable', 'vouched', 0.9, 'confirmed', ${new Date(T0 - 10 * DAY)}, ${new Date(T0 - DAY)})`;
      await sql`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, confidence, status, valid_from, valid_to)
        values ('friendship', ${`${activeVerified.memberId}:ver`}, ${activeVerified.memberId}, 'fact', 'active', ${sql.array(["career:verified"], "TEXT")}, 'shareable', 'vouched', 0.9, 'confirmed', ${new Date(T0 - DAY)}, ${new Date(T0 + 30 * DAY)})`;

      const snap = await loadSnapshot(sql, T0, { app: "friendship", city: "nyc" });

      // Sybil host detected even though bad invitees are removed / in another city
      expect(snap.qualityByMember?.[sybilHost.memberId]?.sybilFlagged).toBe(true);

      // Invitee of banned+removed inviter is flagged and gets no +10 clean inviter provenance bonus
      const badInviteeQ = snap.qualityByMember?.[inviteeOfBad.memberId];
      expect(badInviteeQ?.sybilFlagged).toBe(true);
      expect(badInviteeQ?.provenanceScore).toBe(0); // base 5 - 5 (inviterFlagged), no +10 clean bonus

      // Invitee of active clean SF inviter retains hasCleanInviter (+10) -> base 15 + 10 + 5 + 5 = 35
      const cleanInviteeQ = snap.qualityByMember?.[inviteeOfClean.memberId];
      expect(cleanInviteeQ?.sybilFlagged).toBe(false);
      expect(cleanInviteeQ?.provenanceScore).toBe(35);

      // Proposed and expired career:verified facets do NOT clear unverifiedHype; active confirmed one does (leaving no quality warning)
      expect(snap.qualityByMember?.[proposedVerified.memberId]?.unverifiedHype).toBe(true);
      expect(snap.qualityByMember?.[expiredVerified.memberId]?.unverifiedHype).toBe(true);
      expect(snap.qualityByMember?.[activeVerified.memberId]).toBeUndefined();
    } finally {
      await svc.close();
    }
  }, T);
});
