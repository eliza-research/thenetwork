import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { Accounts } from "../../platform/src/accounts.ts";
import { APPS, type AppId, type AppInfo } from "../../platform/src/apps.ts";
import { PgPeopleStore } from "../../platform/src/pg-store.ts";
import type { Membership, Person } from "../../platform/src/store.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { memberCommandOwner } from "../service/member-command.ts";
import { participationCommand, saveParticipationControl } from "../service/participation-controls.ts";

describe.skipIf(!pgAvailable)("memberCommandOwner hardening (Postgres)", () => {
  const app = APPS.friends;
  const hashKey = "member-command-hardening-hash-key";
  const now = Date.UTC(2026, 10, 18, 16, 0, 0);
  let url = "";
  let sql: SQL;
  let outerAccounts: Accounts;

  function accountsFor(db: SQL): Accounts {
    return new Accounts(new PgPeopleStore(db), {
      hashKey,
      now: () => now,
      apps: (id: AppId) => APPS[id],
      sql: db,
    });
  }

  function scoped<T>(scope: string, work: (tx: SQL) => Promise<T>): Promise<T> {
    return sql.begin(async tx => {
      await tx`set local role network_service`;
      await tx`select set_config('app.app_id', ${scope}, true)`;
      return work(tx);
    });
  }

  async function seedActiveMember(phone: string, name: string): Promise<{ person: Person; membership: Membership; memberId: string }> {
    const joined = await outerAccounts.join(
      app,
      { e164: phone, personId: null },
      { firstName: name, age: 30, consent: { sms: true, wording: app.consent.text } },
    );
    if (!joined.ok) throw new Error(`Failed to join fixture member ${name}: ${joined.error}`);
    const person = await outerAccounts.personFor(phone);
    if (!person) throw new Error(`Expected person row for ${phone}`);
    const memberId = joined.membership.memberId;
    await scoped(app.id, tx =>
      tx`insert into network.members (app_id, id, person_id, name, age, home_city, home_area, prefs, account_status)
         values (${app.id}, ${memberId}, ${person.id}::uuid, ${name}, 30, 'nyc', 'Greenpoint', ${{ categoriesOptIn: ["social", "hobby"], quietHours: [21, 9] }}::jsonb, 'active')`,
    );
    return { person, membership: joined.membership, memberId };
  }

  beforeAll(async () => {
    url = await migratedDb("member_command_hardening");
    sql = new SQL(url);
    outerAccounts = accountsFor(sql);
  }, 120_000);

  afterAll(async () => {
    if (sql) await sql.close();
    if (url) await dropDb(url);
  }, 60_000);

  test("normalizes formatted and padded NANP sender numbers before activeMembership while rejecting invalid app IDs, member IDs, and control-byte phones without PostgreSQL 22021 errors", async () => {
    const phone = "+12125550171";
    const { person, memberId } = await seedActiveMember(phone, "Ari");

    await scoped(app.id, async tx => {
      const txAccounts = accountsFor(tx);
      for (const formatted of ["(212) 555-0171", "+1 212-555-0171", "  212.555.0171  ", "12125550171"]) {
        const resolved = await memberCommandOwner(tx, txAccounts, { app, memberId, e164: formatted });
        expect(resolved?.person.id).toBe(person.id);
        expect(resolved?.membership.memberId).toBe(memberId);
        expect(resolved?.member?.home_city).toBe("nyc");
      }

      for (const badPhone of ["", "   ", "+12125550171\u0000", "+12125550171\n", "+442079460123", "not-a-phone"]) {
        expect(await memberCommandOwner(tx, txAccounts, { app, memberId, e164: badPhone })).toBeUndefined();
      }

      for (const badMemberId of ["", "   ", ` ${memberId} `, `${memberId}\u0000`, `${memberId}\n`]) {
        expect(await memberCommandOwner(tx, txAccounts, { app, memberId: badMemberId, e164: phone })).toBeUndefined();
      }

      for (const badAppId of ["", "unknown", "friends\u0000"]) {
        const badApp = { ...app, id: badAppId } as unknown as AppInfo;
        expect(await memberCommandOwner(tx, txAccounts, { app: badApp, memberId, e164: phone })).toBeUndefined();
      }

      const [alive] = await tx<{ ok: number }[]>`select 1 as ok`;
      expect(alive?.ok).toBe(1);
    });
  });

  test("fails closed on malformed or mismatched binding person UUIDs and non-active membership bindings without aborting the enclosing PostgreSQL transaction", async () => {
    const phone = "+12125550172";
    const { person, membership, memberId } = await seedActiveMember(phone, "Bo");
    const otherPersonId = randomUUID();

    const invalidBindings: Array<{ person: Person; membership: Membership }> = [
      { person: { ...person, id: "not-a-uuid" }, membership: { ...membership, personId: "not-a-uuid" } },
      { person: { ...person, id: `${person.id}\u0000` }, membership: { ...membership, personId: `${person.id}\u0000` } },
      { person: { ...person, id: ` ${person.id} ` }, membership: { ...membership, personId: ` ${person.id} ` } },
      { person, membership: { ...membership, personId: otherPersonId } },
      { person, membership: { ...membership, app: "peon" } },
      { person, membership: { ...membership, state: "paused" } },
      { person, membership: { ...membership, review: "recycled_number" } },
    ];

    await scoped(app.id, async tx => {
      for (const candidate of invalidBindings) {
        const stubAccounts = { activeMembership: async () => candidate };
        expect(await memberCommandOwner(tx, stubAccounts, { app, memberId, e164: phone })).toBeUndefined();
      }

      const upperId = person.id.toUpperCase();
      const upperAccounts = {
        activeMembership: async () => ({
          person: { ...person, id: upperId },
          membership: { ...membership, personId: upperId },
        }),
      };
      const upperResolved = await memberCommandOwner(tx, upperAccounts, { app, memberId, e164: phone });
      expect(upperResolved?.member?.home_area).toBe("Greenpoint");

      const [alive] = await tx<{ ok: number }[]>`select 1 as ok`;
      expect(alive?.ok).toBe(1);
    });
  });

  test("re-verifies canonical platform authority inside tx to block outer-pool and READ COMMITTED TOCTOU mutations after activeMembership resolves", async () => {
    const pause = participationCommand("Pause matching");
    if (!pause) throw new Error("Expected pause command");

    const cases: Array<{
      phone: string;
      name: string;
      revoke: (person: Person) => Promise<void>;
    }> = [
      {
        phone: "+12125550173",
        name: "Cy",
        revoke: async person => {
          await sql`update platform.people set deleted_at = ${new Date(now)} where id = ${person.id}::uuid`;
        },
      },
      {
        phone: "+12125550174",
        name: "Di",
        revoke: async person => {
          await sql`update platform.memberships set state = 'paused' where app_id = ${app.id} and person_id = ${person.id}::uuid`;
        },
      },
      {
        phone: "+12125550175",
        name: "Ed",
        revoke: async person => {
          await sql`update platform.memberships set review = 'recycled_number' where app_id = ${app.id} and person_id = ${person.id}::uuid`;
        },
      },
      {
        phone: "+12125550176",
        name: "Fa",
        revoke: async () => {
          await sql`update platform.phone_identities set hold = 'recycled_number', hold_at = ${new Date(now)} where e164 = '+12125550176'`;
        },
      },
      {
        phone: "+12125550177",
        name: "Gus",
        revoke: async person => {
          await sql`insert into platform.bans (id, scope, person_id, reason, banned_by, at)
            values (${`ban-${person.id}`}, 'person', ${person.id}::uuid, 'safety', 'staff@example.test', ${new Date(now)})`;
        },
      },
      {
        phone: "+12125550178",
        name: "Hal",
        revoke: async person => {
          const [row] = await sql<{ phone_hash: string }[]>`select phone_hash from platform.people where id = ${person.id}::uuid`;
          await sql`insert into platform.suppression (phone_hash, reason, at)
            values (${row!.phone_hash}, 'deleted', ${new Date(now)})`;
        },
      },
    ];

    for (const item of cases) {
      const { person, memberId } = await seedActiveMember(item.phone, item.name);
      const racingAccounts: Pick<Accounts, "activeMembership" | "lowestAge" | "store"> = {
        store: outerAccounts.store,
        lowestAge: (e164, p) => outerAccounts.lowestAge(e164, p),
        activeMembership: async (targetApp, who) => {
          const found = await outerAccounts.activeMembership(targetApp, who);
          await item.revoke(person);
          return found;
        },
      };

      const reply = await scoped(app.id, tx =>
        saveParticipationControl(tx, racingAccounts, { app, memberId, e164: item.phone }, pause, ["social", "hobby"], now),
      );
      expect(reply).toBeUndefined();

      const [memberRow] = await sql<{ participation_state: string }[]>`select participation_state from network.members
        where app_id = ${app.id} and id = ${memberId}`;
      expect(memberRow?.participation_state).toBe("normal");
    }
  });

  test("preserves activeMembership parity for staff safety holds and report safety carryovers so safety-held members can still pause outreach", async () => {
    const phone = "+12125550179";
    const { person, memberId } = await seedActiveMember(phone, "Ivy");
    const pause = participationCommand("Pause matching");
    if (!pause) throw new Error("Expected pause command");

    await sql`insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at)
      values (${person.id}::uuid, ${app.id}, ${randomUUID()}::uuid, ${new Date(now)})`;
    await sql`insert into platform.report_safety_carryovers (app_id, origin_runtime_id, report_id, person_id)
      values (${app.id}, 'friends:nyc', 'report-ivy-1', ${person.id}::uuid)`;

    const reply = await scoped(app.id, async tx => {
      const txAccounts = accountsFor(tx);
      const resolved = await memberCommandOwner(tx, txAccounts, { app, memberId, e164: "(212) 555-0179" });
      expect(resolved?.person.id).toBe(person.id);
      expect(resolved?.member?.participation_state).toBe("normal");
      return saveParticipationControl(tx, txAccounts, { app, memberId, e164: "(212) 555-0179" }, pause, ["social", "hobby"], now);
    });

    expect(reply).toContain("Matching is paused");
    const [memberRow] = await sql<{ participation_state: string }[]>`select participation_state from network.members
      where app_id = ${app.id} and id = ${memberId}`;
    expect(memberRow?.participation_state).toBe("paused");
  });
});
