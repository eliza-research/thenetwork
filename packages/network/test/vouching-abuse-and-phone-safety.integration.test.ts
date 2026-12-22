import { afterAll, describe, expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";

describe.skipIf(!pgAvailable)("vouching abuse revocation, report carryovers, UUID validation, and pre-signup erasure (Postgres)", () => {
  const urls: string[] = [];

  afterAll(async () => {
    for (const u of urls) await dropDb(u);
  });

  test("clears is_seed_voucher on abuse revocation, blocks re-vouching revoked abusers, enforces report_safety_carryovers, rejects non-UUID personId, and expires pre-signup vouches on erasure", async () => {
    const url = await migratedDb("vouching_abuse_and_carryovers");
    urls.push(url);
    const sql = new SQL(url);
    const clock = new SimClock(Date.UTC(2026, 11, 5, 16, 0, 0));
    const service = new NetworkService({
      url,
      clock,
      log: () => {},
      photoStorage: null,
      adapter: () => new DryRunAdapter(() => {}),
      env: { PLATFORM_ENV: "dev", NETWORK_VOUCHING_MODE: "strict_vouch_only" },
      networks: [{ id: "friendship:nyc", matchingEnabled: true }],
      devMatching: ["friendship:nyc"],
    });
    await service.start();
    try {
      const appDef = APPS.friendship;
      const join = async (phone: string, firstName: string) => {
        const res = await service.accounts.join(appDef, { e164: phone, personId: null }, {
          firstName,
          age: 29,
          homeCity: "nyc",
          consent: { sms: true, wording: appDef.consent.text },
        });
        expect(res.ok).toBe(true);
        return (await service.accounts.personFor(phone))!;
      };

      const seed = await join("+12125550721", "Seed");
      const abuser = await join("+12125550722", "Abuser");
      const carryoverTarget = await join("+12125550723", "Held");
      await service.vouching.grantSeedVoucher({ personId: seed.id, allowance: 5 });
      await service.vouching.grantSeedVoucher({ personId: abuser.id, allowance: 3 });

      // 1. Non-UUID person target fails cleanly with vouchee_not_found rather than Postgres 22P02
      const badUuid = await service.vouching.issueVouch({
        voucherPersonId: seed.id,
        target: { kind: "person", personId: "not-a-valid-uuid" },
      });
      expect(badUuid).toMatchObject({ ok: false, error: "vouchee_not_found" });

      // 2. Revoking an abusive seed voucher clears is_seed_voucher so strict_vouch_only denies matching access
      await service.vouching.revokeForAbuse({ voucheePersonId: abuser.id, reason: "confirmed_harassment" });
      const abuserStatus = await service.vouching.getStatusForPerson({ personId: abuser.id, mode: "strict_vouch_only" });
      expect(abuserStatus?.isSeedVoucher).toBe(false);
      expect(abuserStatus?.vouchingRevoked).toBe(true);
      expect(abuserStatus?.access.canEnterMatching).toBe(false);

      // 3. Re-vouching an abuse-revoked person must be rejected with vouchee_blocked
      const revouch = await service.vouching.issueVouch({
        voucherPersonId: seed.id,
        target: { kind: "person", personId: abuser.id },
      });
      expect(revouch).toMatchObject({ ok: false, error: "vouchee_blocked" });

      // 4. Unresolved platform.report_safety_carryovers blocks vouching for that person
      await sql`
        insert into platform.report_safety_carryovers (app_id, origin_runtime_id, report_id, person_id)
        values ('friendship', 'friendship:nyc', 'rep-carry-1', ${carryoverTarget.id}::uuid)`;
      const carryoverRes = await service.vouching.issueVouch({
        voucherPersonId: seed.id,
        target: { kind: "person", personId: carryoverTarget.id },
      });
      expect(carryoverRes).toMatchObject({ ok: false, error: "vouchee_blocked" });

      // 5. erasePerson expires pending pre-signup vouches matching the person's phone hash
      const pendingPhone = "+12125550724";
      const preSignup = await service.vouching.issueVouch({
        voucherPersonId: seed.id,
        target: { kind: "phone", e164: pendingPhone },
      });
      expect(preSignup.ok).toBe(true);
      const pendingPerson = await join(pendingPhone, "Pending");
      // Force the vouch back to pre-signup unbound state (simulating race before bind) and erase
      await sql`
        update platform.member_vouches
        set vouchee_person_id = null
        where id = ${(preSignup as { ok: true; vouchId: string }).vouchId}::uuid`;
      await service.vouching.erasePerson(pendingPerson.id);
      const [afterErase] = await sql<{ status: string; revoked_reason: string | null }[]>`
        select status, revoked_reason from platform.member_vouches
        where id = ${(preSignup as { ok: true; vouchId: string }).vouchId}::uuid`;
      expect(afterErase).toEqual({ status: "expired", revoked_reason: "account_erased" });
    } finally {
      await service.close();
      await sql.close();
    }
  });
});
