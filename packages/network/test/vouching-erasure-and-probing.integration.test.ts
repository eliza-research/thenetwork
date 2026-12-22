import { afterAll, describe, expect, test } from "vitest";
import { MINUTE, SimClock } from "@thenetwork/core";
import { staffUser } from "@thenetwork/platform/staff";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { APPS } from "../../platform/src/apps.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import type { LiveIssueVouchTarget } from "../service/vouching-store.ts";
import { computeVouchAllowance, VouchingPrototypeStore } from "../src/vouching-modes.ts";

describe("computeVouchAllowance for expired vouches", () => {
  const voucher = new VouchingPrototypeStore().registerMember({
    memberId: "voucher", isSeedVoucher: true, seedAllowance: 1, joinedAt: 0,
  });
  const members = new Map([[voucher.memberId, voucher]]);

  test.each([
    { revokedReason: "account_erased", used: 1, remaining: 0 },
    { revokedReason: "duplicate_on_join", used: 0, remaining: 1 },
    { revokedReason: "self_vouch_on_join", used: 0, remaining: 1 },
    { revokedReason: "timeout", used: 0, remaining: 1 },
  ])("$revokedReason leaves $remaining vouches", ({ revokedReason, used, remaining }) => {
    const allowance = computeVouchAllowance(voucher, [{
      id: "v1", voucherId: voucher.memberId, voucheeId: "recipient", createdAt: 1, status: "expired", revokedReason,
    }], members, "strict_vouch_only");
    expect(allowance).toMatchObject({ eligibleToVouch: true, used, remaining });
  });
});

describe.skipIf(!pgAvailable)("live vouching erasure and target privacy", () => {
  const urls: string[] = [];

  afterAll(async () => {
    for (const url of urls) await dropDb(url);
  });

  async function createHarness(name: string) {
    const url = await migratedDb(name);
    urls.push(url);
    const sql = new SQL(url);
    const clock = new SimClock(Date.UTC(2026, 11, 5, 16, 0, 0));
    const service = new NetworkService({
      url,
      clock,
      log: () => {},
      photoStorage: null,
      adapter: () => new DryRunAdapter(() => {}),
      env: { PLATFORM_ENV: "dev", NETWORK_VOUCHING_MODE: "strict_vouch_only", NETWORK_ALLOW_MINORS: "1" },
      networks: [{ id: "friendship:nyc", matchingEnabled: true }],
      devMatching: ["friendship:nyc"],
    });
    await service.start();

    const joinFriend = async (e164: string, firstName: string, age = 29) => {
      const app = APPS.friendship;
      const joined = await service.accounts.join(app, { e164, personId: null }, {
        firstName, age, homeCity: "nyc", consent: { sms: true, wording: app.consent.text },
      });
      expect(joined.ok).toBe(true);
      const person = (await service.accounts.personFor(e164))!;
      const membership = (await service.people.getMembership(person.id, app.id))!;
      return { person, membership };
    };

    const close = async () => {
      await service.close();
      await sql.close();
    };

    return { sql, clock, service, joinFriend, close };
  }

  test("erasure keeps the vouch spent and a later abuse decision penalizes the voucher exactly once", async () => {
    const h = await createHarness("vouch_erasure");
    try {
      const { vouching } = h.service;
      const voucher = await h.joinFriend("+12125550181", "Vera");
      const abuser = await h.joinFriend("+12125550182", "Alex");
      const personId = voucher.person.id;
      const voucheePersonId = abuser.person.id;
      await vouching.grantSeedVoucher({ personId, allowance: 1 });
      expect((await vouching.getStatusForPerson({ personId }))?.allowance.remaining).toBe(1);

      const issued = await vouching.issueVouch({
        voucherPersonId: personId, target: { kind: "person", personId: voucheePersonId },
      });
      if (!issued.ok) throw new Error(issued.error);
      expect(issued.allowanceRemaining).toBe(0);

      await vouching.erasePerson(voucheePersonId);
      expect(await vouching.getStatusForPerson({ personId })).toMatchObject({
        activeVoucheesCount: 0, abuseStrikes: 0, allowance: { used: 1, remaining: 0, slashed: 0 },
      });
      const readVouch = () => h.sql<{ status: string; revoked_reason: string }[]>`
        select status, revoked_reason from platform.member_vouches where id = ${issued.vouchId}::uuid`;
      expect(await readVouch()).toEqual([{ status: "expired", revoked_reason: "account_erased" }]);

      const abuse = { voucheePersonId, reason: "confirmed_abuse" };
      expect(await vouching.revokeForAbuse(abuse)).toMatchObject({
        revokedIncomingVouchIds: [issued.vouchId], penalizedVoucherIds: [personId], suspendedVoucherIds: [],
      });
      expect(await readVouch()).toEqual([{ status: "revoked_abuse", revoked_reason: abuse.reason }]);
      expect(await vouching.revokeForAbuse(abuse)).toMatchObject({
        revokedIncomingVouchIds: [], penalizedVoucherIds: [], suspendedVoucherIds: [],
      });
      expect(await vouching.getStatusForPerson({ personId })).toMatchObject({
        abuseStrikes: 1, allowance: { used: 1, remaining: 0, slashed: 2 },
      });
      const slashes = await h.sql<{ ref_id: string; delta_vouches: number }[]>`
        select ref_id, delta_vouches from platform.member_vouch_ledger
        where person_id = ${personId}::uuid and event_kind = 'abuse_slash'`;
      expect(slashes).toEqual([{ ref_id: `vouch:${issued.vouchId}`, delta_vouches: -2 }]);
    } finally {
      await h.close();
    }
  });

  test("account deletion expires an unbound phone vouch before the same number rejoins", async () => {
    const h = await createHarness("vouch_pending_erasure");
    try {
      const { vouching, accounts } = h.service;
      const voucher = await h.joinFriend("+12125550183", "Vera");
      const e164 = "+12125550184";
      await vouching.grantSeedVoucher({ personId: voucher.person.id, allowance: 2 });
      const issued = await vouching.issueVouch({
        voucherPersonId: voucher.person.id, target: { kind: "phone", e164 },
      });
      if (!issued.ok) throw new Error(issued.error);
      expect(issued.preSignup).toBe(true);
      expect(await vouching.issueVouch({
        voucherPersonId: voucher.person.id, target: { kind: "phone", e164: "+12125550189" },
      })).toMatchObject({ ok: true, preSignup: true, allowanceRemaining: 0 });

      vouching.setMode("off");
      const recipient = await h.joinFriend(e164, "Robin");
      expect((await vouching.cohortStats()).pendingPreSignupVouches).toBe(2);
      expect(await accounts.deleteAll({ e164, personId: recipient.person.id })).toBe(true);
      expect((await vouching.cohortStats()).pendingPreSignupVouches).toBe(1);
      expect((await vouching.getStatusForPerson({ personId: voucher.person.id }))?.allowance.remaining).toBe(0);
      const rows = await h.sql<{ vouchee_person_id: string | null; status: string; revoked_reason: string }[]>`
        select vouchee_person_id, status, revoked_reason from platform.member_vouches where id = ${issued.vouchId}::uuid`;
      expect(rows).toEqual([{ vouchee_person_id: null, status: "expired", revoked_reason: "account_erased" }]);

      h.clock.advance(MINUTE);
      vouching.setMode("strict_vouch_only");
      const rejoined = await h.joinFriend(e164, "Robin");
      expect((await vouching.getStatusForPerson({ personId: rejoined.person.id }))?.access).toMatchObject({
        tier: "waitlisted", activeVoucherIds: [], canEnterMatching: false,
      });
    } finally {
      await h.close();
    }
  });

  test("waitlisted, meetup-ineligible and exhausted adults get only voucher errors for every target", async () => {
    const h = await createHarness("vouch_target_privacy");
    try {
      const { vouching } = h.service;
      const voucher = await h.joinFriend("+12125550185", "Vera");
      const voucherPersonId = voucher.person.id;
      const minorPhone = "+12125550186";
      const bannedPhone = "+12125550187";
      const minor = await h.joinFriend(minorPhone, "Mia", 16);
      const minorCode = await vouching.ensureVouchCode(minor.person.id);
      const banned = await h.joinFriend(bannedPhone, "Ben");
      const ban = await h.service.ban(
        staffUser("staff-admin", [{ role: "admin", app: "*" }, { role: "safety", app: "*" }], "token"),
        h.service.runtimeFor("friendship")!, banned.membership.memberId, "phone", "confirmed spam",
      );
      expect(ban.ok).toBe(true);

      const probes: { target: LiveIssueVouchTarget; error: string }[] = [
        { target: { kind: "phone", e164: minorPhone }, error: "under_age" },
        { target: { kind: "code", code: minorCode }, error: "under_age" },
        { target: { kind: "person", personId: minor.person.id }, error: "under_age" },
        { target: { kind: "phone", e164: bannedPhone }, error: "vouchee_blocked" },
        { target: { kind: "code", code: "VCH-ZZZZ9999" }, error: "vouchee_not_found" },
        { target: { kind: "person", personId: voucherPersonId }, error: "self_vouch" },
      ];
      for (const { target } of probes) {
        expect(await vouching.issueVouch({ voucherPersonId, target })).toMatchObject({
          ok: false, error: "voucher_not_eligible", ineligibleReason: "not_admitted",
        });
        expect(await vouching.issueVouch({ voucherPersonId, target, mode: "soft_priority_vouch" })).toMatchObject({
          ok: false, error: "voucher_not_eligible", ineligibleReason: "needs_clean_meetup",
        });
      }

      await vouching.grantSeedVoucher({ personId: voucherPersonId, allowance: 1 });
      for (const { target, error } of probes) {
        expect(await vouching.issueVouch({ voucherPersonId, target })).toMatchObject({ ok: false, error });
      }
      expect(await vouching.issueVouch({
        voucherPersonId, target: { kind: "phone", e164: "+12125550188" },
      })).toMatchObject({ ok: true, allowanceRemaining: 0 });
      for (const { target } of probes) {
        expect(await vouching.issueVouch({ voucherPersonId, target })).toMatchObject({
          ok: false, error: "no_allowance_remaining",
        });
      }
    } finally {
      await h.close();
    }
  });
});
