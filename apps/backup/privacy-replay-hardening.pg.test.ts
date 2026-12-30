import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, test } from "vitest";
import { SQL } from "../../packages/core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../packages/db/test/pg.ts";
import { replayPrivacy } from "./privacy-replay.ts";

if (!pgAvailable && process.env.REQUIRE_PG === "1") throw new Error("Postgres required");

describe.skipIf(!pgAvailable)("privacy-replay share_grants and pending_texts hardening", () => {
  const dbs: string[] = [];

  async function caseDatabase(prefix: string): Promise<string> {
    const url = await migratedDb(prefix);
    dbs.push(url);
    return url;
  }

  afterAll(async () => {
    for (const url of dbs) await dropDb(url);
  }, 60_000);

  test("revokes share_grants for phone_hash-only bans and post-backup erasures, and purges pending_texts for erasures and suppressions", async () => {
    const sourceUrl = await caseDatabase("priv_replay_src");
    const targetUrl = await caseDatabase("priv_replay_dst");
    const sourceSql = new SQL({ url: sourceUrl, max: 1 });
    const targetSql = new SQL({ url: targetUrl, max: 1 });
    try {
      const grantedAt = new Date("2026-11-28T08:00:00Z");
      const banAt = new Date("2026-11-29T09:00:00Z");
      const queuedAt = new Date("2026-11-29T12:00:00Z");

      // 1. Phone-hash-only ban (person recreated after backup under a new UUID, same phone_hash)
      const restoredBannedPerson = randomUUID();
      const postBackupBannedPerson = randomUUID();
      const bannedHash = "1".repeat(64);
      await targetSql`insert into platform.people (id, phone_hash) values (${restoredBannedPerson}::uuid, ${bannedHash})`;
      await targetSql`insert into platform.share_grants (person_id, from_app, to_app, fields, granted_at)
        values (${restoredBannedPerson}::uuid, 'love', 'friendship', array['city'], ${grantedAt})`;
      await sourceSql`insert into platform.people (id, phone_hash) values (${postBackupBannedPerson}::uuid, ${bannedHash})`;
      await sourceSql`insert into platform.bans (id, scope, person_id, phone_hash, reason, banned_by, at)
        values (${`ban_${randomUUID()}`}, 'phone', ${postBackupBannedPerson}::uuid, ${bannedHash}, 'abuse', 'safety@thenetwork.test', ${banAt})`;

      // 2. Post-backup GDPR erasure with active share_grants & pending_texts
      const erasedPerson = randomUUID();
      const erasedHash = "2".repeat(64);
      await targetSql`insert into platform.people (id, phone_hash) values (${erasedPerson}::uuid, ${erasedHash})`;
      await targetSql`insert into platform.share_grants (person_id, from_app, to_app, fields, granted_at)
        values (${erasedPerson}::uuid, 'friendship', 'career', array['city'], ${grantedAt})`;
      await targetSql`insert into platform.pending_texts (phone_hash, kind, app_id, name, age, at)
        values (${erasedHash}, 'join', 'friendship', 'Erased User', 29, ${grantedAt})`;
      await sourceSql`insert into platform.people (id, phone_hash, deleted_at) values (${erasedPerson}::uuid, null, ${banAt})`;
      await sourceSql`insert into platform.erasure_ledger (person_id, erased_at) values (${erasedPerson}::uuid, ${banAt})`;

      // 3. Post-backup global suppression with queued pending_texts
      const suppressedHash = "3".repeat(64);
      await targetSql`insert into platform.pending_texts (phone_hash, kind, app_id, name, age, at)
        values (${suppressedHash}, 'looking_for', 'love', 'Stopped User', 31, ${grantedAt})`;
      await sourceSql`insert into platform.suppression (phone_hash, reason, at)
        values (${suppressedHash}, 'user_stop', ${banAt})`;

      const res = await replayPrivacy({ sourceUrl, targetUrl, queuedAt });
      expect(res.bans).toBe(1);
      expect(res.erasures).toBe(1);
      expect(res.suppressions).toBe(1);

      const [bannedGrant] = await targetSql<{ revoked_at: Date | null }[]>`
        select revoked_at from platform.share_grants where person_id = ${restoredBannedPerson}::uuid`;
      expect(bannedGrant?.revoked_at).not.toBeNull();

      const [erasedGrant] = await targetSql<{ revoked_at: Date | null }[]>`
        select revoked_at from platform.share_grants where person_id = ${erasedPerson}::uuid`;
      expect(erasedGrant?.revoked_at).not.toBeNull();

      const remainingTexts = await targetSql<{ phone_hash: string }[]>`
        select phone_hash from platform.pending_texts where phone_hash = any(${[erasedHash, suppressedHash]}::text[])`;
      expect(remainingTexts).toHaveLength(0);
    } finally {
      await sourceSql.close();
      await targetSql.close();
    }
  }, 120_000);
});
