import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { lockPeerOpportunityContact, peerOpportunityContactRestricted } from "../service/peer-opportunity-admission.ts";

describe.skipIf(!pgAvailable)("peerOpportunityContactRestricted fail-closed hardening in PostgreSQL", () => {
  const app = "friendship";
  const now = Date.UTC(2026, 10, 16, 12, 0, 0);
  const alice = "poa_alice";
  const bob = "poa_bob";
  const ghost = "poa_deleted_member";
  const oppVerified = "poa_opp_verified";
  const oppGhost = "poa_opp_ghost";
  const oppFailTag = "poa_opp_fail_tag";
  let url: string;
  let sql: SQL;

  function scoped<T>(work: (tx: SQL) => Promise<T>): Promise<T> {
    return sql.begin(async tx => {
      await tx`set local role network_service`;
      await tx`select set_config('app.app_id', ${app}, true)`;
      return work(tx);
    });
  }

  beforeAll(async () => {
    url = await migratedDb("peer_opp_admission");
    sql = new SQL(url);
    await scoped(async tx => {
      const personAlice = "11111111-1111-4111-8111-111111111111";
      const personBob = "22222222-2222-4222-8222-222222222222";
      await tx`insert into platform.people (id, lowest_age) values
        (${personAlice}::uuid, 31),
        (${personBob}::uuid, 32)`;
      await tx`insert into network.members (id, name, home_city, age, person_id) values
        (${alice}, 'Alice', 'nyc', 31, ${personAlice}::uuid),
        (${bob}, 'Bob', 'nyc', 32, ${personBob}::uuid)`;
      await tx`insert into network.opportunities (id, kind, category, city, objective, state) values
        (${oppVerified}, '1on1', 'friendship', 'nyc', 'Coffee meetup', 'SCHEDULED'),
        (${oppGhost}, 'group', 'friendship', 'nyc', 'Group coffee', 'SCHEDULED'),
        (${oppFailTag}, '1on1', 'friendship', 'nyc', 'Coffee meetup', 'SCHEDULED')`;
      await tx`insert into network.participations (opportunity_id, member_id, role, status) values
        (${oppVerified}, ${alice}, 'participant', 'confirmed'),
        (${oppVerified}, ${bob}, 'participant', 'confirmed'),
        (${oppGhost}, ${alice}, 'participant', 'confirmed'),
        (${oppFailTag}, ${alice}, 'participant', 'confirmed'),
        (${oppFailTag}, ${bob}, 'participant', 'confirmed')`;
      // Verified staff facets for alice & bob
      await tx`insert into network.facets (id, member_id, kind, value, tags, source, status, privacy_scope, provenance) values
        (${`${alice}:verify:age`}, ${alice}, 'trait', 'verified', ${tx.array(["verify:age:pass"], "TEXT")}, 'staff', 'confirmed', 'agent_private', 'said'),
        (${`${alice}:verify:liveness`}, ${alice}, 'trait', 'verified', ${tx.array(["verify:liveness:pass"], "TEXT")}, 'staff', 'confirmed', 'agent_private', 'said'),
        (${`${bob}:verify:age`}, ${bob}, 'trait', 'verified', ${tx.array(["verify:age:pass"], "TEXT")}, 'staff', 'confirmed', 'agent_private', 'said'),
        (${`${bob}:verify:liveness`}, ${bob}, 'trait', 'verified', ${tx.array(["verify:liveness:pass"], "TEXT")}, 'staff', 'confirmed', 'agent_private', 'said')`;
      // Valid outbound proposal
      await tx`insert into network.messages (id, member_id, opportunity_id, direction, type, body, ts, booking_roster_member_ids) values
        ('poa_msg_ok', ${alice}, ${oppVerified}, 'outbound', 'proposal', 'Meet up', ${new Date(now)}, ${tx.array([alice, bob], "TEXT")}),
        ('poa_msg_ghost', ${alice}, ${oppGhost}, 'outbound', 'proposal', 'Group meet', ${new Date(now)}, ${tx.array([alice, ghost], "TEXT")}),
        ('poa_msg_failtag', ${alice}, ${oppFailTag}, 'outbound', 'proposal', 'Meet up', ${new Date(now)}, ${tx.array([alice, bob], "TEXT")})`;
    });
  }, 120_000);

  afterAll(async () => {
    await sql?.close();
    if (url) await dropDb(url);
  });

  test("fails closed when booking_roster_member_ids contains an unresolved/deleted member", async () => {
    expect(await scoped(tx => peerOpportunityContactRestricted(tx, app, alice, ["poa_msg_ok"], now))).toBe(false);
    expect(await scoped(tx => peerOpportunityContactRestricted(tx, app, alice, ["poa_msg_ghost"], now))).toBe(true);
  });

  test("fails closed when a staff verification facet carries both pass and fail tags", async () => {
    await scoped(async tx => {
      await tx`update network.facets set tags = ${tx.array(["verify:age:pass", "verify:age:fail"], "TEXT")}
        where app_id = ${app} and id = ${`${bob}:verify:age`}`;
      try {
        expect(await peerOpportunityContactRestricted(tx, app, alice, ["poa_msg_failtag"], now)).toBe(true);
      } finally {
        await tx`update network.facets set tags = ${tx.array(["verify:age:pass"], "TEXT")}
          where app_id = ${app} and id = ${`${bob}:verify:age`}`;
      }
    });
  });

  test("fails closed on non-safe-integer timestamps instead of failing open or throwing raw DB errors", async () => {
    expect(await scoped(tx => peerOpportunityContactRestricted(tx, app, alice, ["poa_msg_ok"], Number.NaN))).toBe(true);
    expect(await scoped(tx => peerOpportunityContactRestricted(tx, app, alice, ["poa_msg_ok"], Number.POSITIVE_INFINITY))).toBe(true);
    expect(await scoped(tx => peerOpportunityContactRestricted(tx, app, alice, ["poa_msg_ok"], now + 0.5))).toBe(true);
  });

  test("fails closed on malformed identifiers/message ids and handles lockPeerOpportunityContact safely", async () => {
    expect(await scoped(tx => peerOpportunityContactRestricted(tx, app, alice, [""], now))).toBe(true);
    expect(await scoped(tx => peerOpportunityContactRestricted(tx, app, " " + alice, ["poa_msg_ok"], now))).toBe(true);
    expect(await scoped(tx => peerOpportunityContactRestricted(tx, " " + app, alice, ["poa_msg_ok"], now))).toBe(true);
    await expect(scoped(tx => lockPeerOpportunityContact(tx, app, "missing-rt", alice, "poa_msg_ok"))).resolves.toBeUndefined();
  });
});
