import { expect, test } from "vitest";
import { CITY_TZ, DAY, fromLocal } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { Accounts } from "../../platform/src/accounts.ts";
import { APPS } from "../../platform/src/apps.ts";
import { PgPeopleStore } from "../../platform/src/pg-store.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { cancelTravelPresence } from "../service/travel-presence.ts";

test.skipIf(!pgAvailable)("cancelTravelPresence deletes the selected valid trip row even when an earlier malformed row exists", async () => {
  const url = await migratedDb("travel_cancel_row_id");
  const sql = new SQL(url);
  const app = APPS.friendship;
  const e164 = "+12125550191";
  const now = Date.UTC(2026, 6, 1, 12); // 2026-07-01T12:00:00Z
  const accountsFor = (tx: SQL) =>
    new Accounts(new PgPeopleStore(tx), { hashKey: "travel-cancel-row-id-fixture", now: () => now, apps: id => APPS[id], sql: tx });
  try {
    const joined = await accountsFor(sql).join(
      app,
      { e164, personId: null },
      { firstName: "Mina", age: 30, homeCity: "nyc", consent: { sms: true, wording: app.consent.text } },
    );
    if (!joined.ok) throw new Error("join failed");
    const memberId = joined.membership.memberId;

    await sql`insert into network.members (app_id, id, person_id, name, home_city, account_status, opted_out)
      values (${app.id}, ${memberId}, ${joined.membership.personId}, 'Mina', 'nyc', 'active', false)`;

    const malformedFrom = fromLocal(2026, 7, 3, 0, CITY_TZ.sf);
    const malformedTo = fromLocal(2026, 7, 2, 0, CITY_TZ.sf); // to_at > now, but from_at > to_at (invalid window)
    const validFrom = fromLocal(2026, 7, 10, 0, CITY_TZ.sf);
    const validTo = fromLocal(2026, 7, 15, 0, CITY_TZ.sf);

    const [malformed] = await sql<{ id: string }[]>`insert into network.presence (app_id, member_id, city, type, from_at, to_at)
      values (${app.id}, ${memberId}, 'sf', 'temporary', ${new Date(malformedFrom)}, ${new Date(malformedTo)}) returning id`;
    const [valid] = await sql<{ id: string }[]>`insert into network.presence (app_id, member_id, city, type, from_at, to_at)
      values (${app.id}, ${memberId}, 'sf', 'temporary', ${new Date(validFrom)}, ${new Date(validTo)}) returning id`;

    const reply = await sql.begin(tx =>
      cancelTravelPresence(tx, accountsFor(tx), { app, memberId, e164 }, "sf", now),
    );
    expect(reply).toBe(`Removed in ${app.domain}: San Francisco trip from 2026-07-10 until 2026-07-15 (end date excluded).`);

    const remaining = await sql<{ id: string }[]>`select id from network.presence
      where app_id=${app.id} and member_id=${memberId} and type='temporary' and city='sf' order by id asc`;
    expect(remaining.map(r => r.id)).toEqual([malformed!.id]);
    expect(remaining.some(r => r.id === valid!.id)).toBe(false);

    const secondReply = await sql.begin(tx =>
      cancelTravelPresence(tx, accountsFor(tx), { app, memberId, e164 }, "sf", now),
    );
    expect(secondReply).toBe(`No saved San Francisco trip in ${app.domain}.`);
  } finally {
    await sql.close();
    await dropDb(url);
  }
});

test.skipIf(!pgAvailable)("cancelTravelPresence deterministically deletes the earliest-ending trip when two trips share from_at", async () => {
  const url = await migratedDb("travel_cancel_same_from");
  const sql = new SQL(url);
  const app = APPS.friendship;
  const e164 = "+12125550192";
  const now = Date.UTC(2026, 6, 1, 12);
  const accountsFor = (tx: SQL) =>
    new Accounts(new PgPeopleStore(tx), { hashKey: "travel-cancel-same-from-fixture", now: () => now, apps: id => APPS[id], sql: tx });
  try {
    const joined = await accountsFor(sql).join(
      app,
      { e164, personId: null },
      { firstName: "Nora", age: 30, homeCity: "nyc", consent: { sms: true, wording: app.consent.text } },
    );
    if (!joined.ok) throw new Error("join failed");
    const memberId = joined.membership.memberId;

    await sql`insert into network.members (app_id, id, person_id, name, home_city, account_status, opted_out)
      values (${app.id}, ${memberId}, ${joined.membership.personId}, 'Nora', 'nyc', 'active', false)`;

    const sameFrom = fromLocal(2026, 7, 10, 0, CITY_TZ.sf);
    const laterTo = fromLocal(2026, 7, 20, 0, CITY_TZ.sf);
    const earlierTo = fromLocal(2026, 7, 14, 0, CITY_TZ.sf);

    // Insert the longer trip first so physical ctid order puts it before the shorter trip
    const [longer] = await sql<{ id: string }[]>`insert into network.presence (app_id, member_id, city, type, from_at, to_at)
      values (${app.id}, ${memberId}, 'sf', 'temporary', ${new Date(sameFrom)}, ${new Date(laterTo)}) returning id`;
    const [shorter] = await sql<{ id: string }[]>`insert into network.presence (app_id, member_id, city, type, from_at, to_at)
      values (${app.id}, ${memberId}, 'sf', 'temporary', ${new Date(sameFrom)}, ${new Date(earlierTo)}) returning id`;

    const reply = await sql.begin(tx =>
      cancelTravelPresence(tx, accountsFor(tx), { app, memberId, e164 }, "sf", now),
    );
    expect(reply).toBe(`Removed in ${app.domain}: San Francisco trip from 2026-07-10 until 2026-07-14 (end date excluded).`);

    const remaining = await sql<{ id: string; to_at: Date }[]>`select id, to_at from network.presence
      where app_id=${app.id} and member_id=${memberId} and type='temporary' and city='sf' order by id asc`;
    expect(remaining.map(r => r.id)).toEqual([longer!.id]);
    expect(remaining[0]!.to_at.getTime()).toBe(laterTo);
    expect(remaining.some(r => r.id === shorter!.id)).toBe(false);
    expect(laterTo - earlierTo).toBe(6 * DAY);
  } finally {
    await sql.close();
    await dropDb(url);
  }
});
