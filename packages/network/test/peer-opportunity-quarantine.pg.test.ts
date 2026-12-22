import { describe, expect, test } from "vitest";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { peerOpportunityContactRestricted } from "../service/peer-opportunity-admission.ts";

describe.skipIf(!pgAvailable)("peerOpportunityContactRestricted quarantine guard", () => {
  test("blocks queued peer-contact delivery while any roster participant has an active uncleared safety quarantine and allows after clearance", async () => {
    const url = await migratedDb("peer_opp_quarantine");
    const sql = new SQL({ url, max: 4 });
    const now = Date.UTC(2026, 5, 1, 12, 0, 0);
    const alicePerson = "11111111-1111-4111-8111-111111111111";
    const bobPerson = "22222222-2222-4222-8222-222222222222";

    try {
      await sql`insert into platform.people (id, lowest_age) values
        (${alicePerson}::uuid, 26),
        (${bobPerson}::uuid, 27)`;

      await sql`insert into network.members (app_id, id, person_id, name, home_city, age) values
        ('ntwrk', 'alice', ${alicePerson}::uuid, 'Alice', 'nyc', 26),
        ('ntwrk', 'bob', ${bobPerson}::uuid, 'Bob', 'nyc', 27)`;

      await sql`insert into network.opportunities (app_id, id, kind, state, city, objective, created_at, updated_at)
        values ('ntwrk', 'opp-q1', 'dinner', 'open', 'nyc', 'Dinner intro', ${new Date(now)}, ${new Date(now)})`;

      await sql`insert into network.messages (app_id, id, member_id, direction, channel, body, type, status, opportunity_id, booking_roster_member_ids, proactive, system, ts)
        values ('ntwrk', 'msg-q1', 'alice', 'outbound', 'sms', 'Meet Bob tonight', 'proposal', 'queued', 'opp-q1', array['alice', 'bob']::text[], false, false, ${new Date(now)})`;

      const checkAsService = (at: number) =>
        sql.begin(async (tx) => {
          await tx.unsafe("set local role network_service");
          await tx`select set_config('app.app_id', 'ntwrk', true)`;
          return peerOpportunityContactRestricted(tx as unknown as SQL, "ntwrk", "alice", ["msg-q1"], at);
        });

      // Baseline: clean roster is permitted under network_service FORCE RLS.
      expect(await checkAsService(now)).toBe(false);

      // Active uncleared quarantine on peer Bob must block delivery.
      await sql`insert into platform.person_safety_quarantine (person_id, reason, origin_app, active, created_at)
        values (${bobPerson}, 'urgent_safety_report', 'love', true, ${now})`;

      expect(await checkAsService(now + 1000)).toBe(true);

      // Cleared quarantine must not continue blocking delivery.
      await sql`update platform.person_safety_quarantine
        set active = false, cleared_at = ${now + 2000}
        where person_id = ${bobPerson}`;

      expect(await checkAsService(now + 3000)).toBe(false);
    } finally {
      await sql.close();
      await dropDb(url);
    }
  }, 60_000);
});
