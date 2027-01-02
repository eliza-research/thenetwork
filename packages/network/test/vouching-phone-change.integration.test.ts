import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { MINUTE, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";

describe.skipIf(!pgAvailable)("PgPeopleStore.movePhone reconciles platform.member_vouches", () => {
  const secret = "synthetic-vouch-phone-change-secret-2026-test";
  const clock = new SimClock(Date.UTC(2026, 11, 6, 16, 0, 0));
  let url = "";
  let sql: SQL;
  let service: NetworkService;

  const joinFriend = async (phone: string, firstName: string, age = 29) => {
    clock.advance(MINUTE);
    const joined = await service.accounts.join(
      APPS.friendship,
      { e164: phone, personId: null },
      {
        firstName,
        age,
        homeCity: "nyc",
        consent: { sms: true, wording: APPS.friendship.consent.text },
      },
    );
    expect(joined.ok).toBe(true);
    const person = (await service.accounts.personFor(phone))!;
    const membership = (await service.people.getMembership(person.id, "friendship"))!;
    return { person, membership };
  };

  const changePhone = async (personId: string, oldE164: string, newE164: string) => {
    clock.advance(MINUTE);
    const started = await service.accounts.startNumberChange(
      APPS.friendship,
      { e164: oldE164, personId },
      newE164,
      true,
      async () => true,
    );
    expect(started).toEqual({ ok: true });
    clock.advance(MINUTE);
    const confirmed = await service.accounts.confirmNumberChange(
      { e164: oldE164, personId },
      async () => true,
    );
    expect(confirmed).toMatchObject({ ok: true, e164: newE164, personId });
  };

  beforeAll(async () => {
    url = await migratedDb("vouching_phone_change");
    sql = new SQL(url);
    service = new NetworkService({
      url,
      clock,
      log: () => {},
      photoStorage: null,
      adapter: () => new DryRunAdapter(() => {}),
      env: {
        PLATFORM_ENV: "dev",
        SERVICE_TURN_SECRET: secret,
        NETWORK_VOUCHING_MODE: "strict_vouch_only",
      },
      networks: [{ id: "friendship:nyc", matchingEnabled: true }],
      devMatching: ["friendship:nyc"],
    });
    await service.start();
  });

  afterAll(async () => {
    await service.close();
    await sql.close();
    await dropDb(url);
  });

  test("expires pending self-vouch when voucher moves their account onto the pre-vouched number", async () => {
    const oldPhone = "+12125550201";
    const newPhone = "+12125550202";
    const bob = await joinFriend(oldPhone, "Bob");
    await service.vouching.grantSeedVoucher({ personId: bob.person.id, allowance: 3 });

    const preVouch = await service.vouching.issueVouch({
      voucherPersonId: bob.person.id,
      target: { kind: "phone", e164: newPhone },
      originAppId: "friendship",
    });
    expect(preVouch.ok).toBe(true);

    await changePhone(bob.person.id, oldPhone, newPhone);

    const rows = await sql<{ status: string; revoked_reason: string | null; vouchee_person_id: string | null }[]>`
      select status, revoked_reason, vouchee_person_id::text as vouchee_person_id
      from platform.member_vouches
      where voucher_person_id = ${bob.person.id}::uuid`;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: "expired",
      revoked_reason: "self_vouch_on_phone_change",
      vouchee_person_id: null,
    });

    const status = await service.vouching.getStatusForPerson({ personId: bob.person.id });
    expect(status!.access.activeVoucherIds).toEqual([]);
  });

  test("clears stale vouchee_phone_hash on phone change so voucher can vouch a future owner of the recycled number", async () => {
    const alicePhone = "+12125550211";
    const bobOldPhone = "+12125550212";
    const bobNewPhone = "+12125550213";

    const alice = await joinFriend(alicePhone, "Alice");
    const bob = await joinFriend(bobOldPhone, "Bob");
    await service.vouching.grantSeedVoucher({ personId: alice.person.id, allowance: 4 });

    const vouchBob = await service.vouching.issueVouch({
      voucherPersonId: alice.person.id,
      target: { kind: "phone", e164: bobOldPhone },
      originAppId: "friendship",
    });
    expect(vouchBob.ok).toBe(true);

    await changePhone(bob.person.id, bobOldPhone, bobNewPhone);

    // Charlie joins with Bob's recycled old number
    const charlie = await joinFriend(bobOldPhone, "Charlie");

    // Alice can now vouch for Charlie using the recycled number while Bob keeps his active vouch
    const vouchCharlie = await service.vouching.issueVouch({
      voucherPersonId: alice.person.id,
      target: { kind: "phone", e164: bobOldPhone },
      originAppId: "friendship",
    });
    expect(vouchCharlie).toMatchObject({ ok: true, voucheePersonId: charlie.person.id });

    // Alice still cannot double-vouch Bob on Bob's new number
    const dupBob = await service.vouching.issueVouch({
      voucherPersonId: alice.person.id,
      target: { kind: "phone", e164: bobNewPhone },
      originAppId: "friendship",
    });
    expect(dupBob).toMatchObject({ ok: false, error: "duplicate_vouch" });

    const bobStatus = await service.vouching.getStatusForPerson({ personId: bob.person.id });
    expect(bobStatus!.access.activeVoucherIds).toContain(alice.person.id);
    const charlieStatus = await service.vouching.getStatusForPerson({ personId: charlie.person.id });
    expect(charlieStatus!.access.activeVoucherIds).toContain(alice.person.id);
  });

  test("binds pending pre-signup vouches on the new number and expires duplicates from vouchers who already vouched the mover", async () => {
    const alicePhone = "+12125550221";
    const carolPhone = "+12125550222";
    const daveOldPhone = "+12125550223";
    const daveNewPhone = "+12125550224";

    const alice = await joinFriend(alicePhone, "Alice");
    const carol = await joinFriend(carolPhone, "Carol");
    const dave = await joinFriend(daveOldPhone, "Dave");
    await service.vouching.grantSeedVoucher({ personId: alice.person.id, allowance: 4 });
    await service.vouching.grantSeedVoucher({ personId: carol.person.id, allowance: 4 });

    // Alice vouches Dave at his old number AND pre-vouches daveNewPhone; Carol pre-vouches daveNewPhone
    expect((await service.vouching.issueVouch({
      voucherPersonId: alice.person.id,
      target: { kind: "phone", e164: daveOldPhone },
      originAppId: "friendship",
    })).ok).toBe(true);
    expect((await service.vouching.issueVouch({
      voucherPersonId: alice.person.id,
      target: { kind: "phone", e164: daveNewPhone },
      originAppId: "friendship",
    })).ok).toBe(true);
    expect((await service.vouching.issueVouch({
      voucherPersonId: carol.person.id,
      target: { kind: "phone", e164: daveNewPhone },
      originAppId: "friendship",
    })).ok).toBe(true);

    await changePhone(dave.person.id, daveOldPhone, daveNewPhone);

    const rows = await sql<{
      voucher_person_id: string;
      vouchee_person_id: string | null;
      status: string;
      revoked_reason: string | null;
    }[]>`
      select voucher_person_id::text as voucher_person_id,
             vouchee_person_id::text as vouchee_person_id,
             status,
             revoked_reason
      from platform.member_vouches
      where voucher_person_id in (${alice.person.id}::uuid, ${carol.person.id}::uuid)
      order by created_at asc, id asc`;

    const carolRow = rows.find(r => r.voucher_person_id === carol.person.id);
    expect(carolRow).toMatchObject({
      vouchee_person_id: dave.person.id,
      status: "active",
    });

    const aliceRows = rows.filter(r => r.voucher_person_id === alice.person.id);
    expect(aliceRows).toHaveLength(2);
    expect(aliceRows.filter(r => r.status === "active")).toHaveLength(1);
    expect(aliceRows.find(r => r.status === "expired")).toMatchObject({
      vouchee_person_id: null,
      status: "expired",
      revoked_reason: "duplicate_on_phone_change",
    });
  });
});
