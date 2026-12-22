import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SimClock, type AppId } from "@thenetwork/core";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { APPS } from "../../platform/src/apps.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { loadSnapshot } from "../service/snapshot.ts";

describe.skipIf(!pgAvailable)("Vouching uses the youngest reading from spec/memberAge.md", () => {
  const clock = new SimClock(Date.UTC(2026, 11, 5, 16));
  let url: string;
  let service: NetworkService;
  let voucherPersonId: string;

  async function join(app: AppId, e164: string, birthDate: number) {
    const result = await service.accounts.join(APPS[app], { e164, personId: null }, {
      firstName: "Sam", birthDate, homeCity: "nyc",
      consent: { sms: true, wording: APPS[app].consent.text },
    });
    if (!result.ok) throw new Error(result.error);
    return result.membership;
  }

  beforeAll(async () => {
    url = await migratedDb("vouch_birth_age");
    service = new NetworkService({
      url, clock, log: () => {}, photoStorage: null, env: { PLATFORM_ENV: "dev" },
      adapter: () => new DryRunAdapter(() => {}),
      networks: [{ id: "ntwrk:nyc" }, { id: "friendship:nyc" }],
      vouchingMode: "strict_vouch_only",
    });
    await service.start();
    const adult = await join("friendship", "+12125550201", 19960601);
    voucherPersonId = adult.personId;
    await service.vouching.grantSeedVoucher({ personId: voucherPersonId, allowance: 5 });
  });

  afterAll(async () => {
    await service?.close();
    if (url) await dropDb(url);
  });

  test("an 18-year-old with only a birth date can vouch across apps", async () => {
    const { personId } = await join("ntwrk", "+12125550202", 20080601);
    expect(await service.people.getPerson(personId)).toMatchObject({ lowestAge: null, birth: { birthDate: 20080601 } });
    await service.vouching.grantSeedVoucher({ personId });
    const status = await service.vouching.getStatusForPerson({ personId });
    expect(status?.allowance.eligibleToVouch).toBe(true);

    const target = await join("friendship", "+12125550203", 19950601);
    expect(await service.vouching.issueVouch({
      voucherPersonId: personId, target: { kind: "person", personId: target.personId },
    })).toMatchObject({ ok: true });
    const access = await service.runtimeFor("friendship")!.evaluateVouchAccess(target.memberId);
    expect(access).toMatchObject({ canEnterMatching: true, tier: "vouched", activeVoucherIds: [personId] });
  });

  test("a 15-year-old cannot receive or issue a vouch even with an adult hint", async () => {
    const e164 = "+12125550204";
    const { personId } = await join("friendship", e164, 20110601);
    expect(await service.people.getPerson(personId)).toMatchObject({ lowestAge: null, birth: { birthDate: 20110601 } });
    expect(await service.vouching.issueVouch({ voucherPersonId, target: { kind: "phone", e164 } }))
      .toMatchObject({ ok: false, error: "under_age" });
    expect(await service.vouching.issueVouch({
      voucherPersonId: personId, voucherIsAdult: true, target: { kind: "person", personId: voucherPersonId },
    })).toMatchObject({ ok: false, error: "under_age" });
  });

  test("a declined phone retains its age floor before signup", async () => {
    const e164 = "+12125550205";
    await service.accounts.recordAge(e164, undefined, 12);
    expect(await service.accounts.personFor(e164)).toBeUndefined();
    expect(await service.vouching.issueVouch({ voucherPersonId, target: { kind: "phone", e164 } }))
      .toMatchObject({ ok: false, error: "under_age" });
  });

  test("a pending vouch does not admit a phone owner who joins at 15", async () => {
    const e164 = "+12125550207";
    expect(await service.vouching.issueVouch({ voucherPersonId, target: { kind: "phone", e164 } }))
      .toMatchObject({ ok: true, preSignup: true });
    const teen = await join("friendship", e164, 20110601);
    const access = await service.runtimeFor("friendship")!.evaluateVouchAccess(teen.memberId);
    expect(access).toMatchObject({ canEnterMatching: false, activeVoucherIds: [] });
    const status = await service.vouching.getStatusForPerson({ personId: teen.personId });
    expect(status?.access.activeVoucherIds).toEqual([]);
  });

  test("a signup cap invalidates a voucher even in an older adult snapshot", async () => {
    const target = await join("friendship", "+12125550206", 19950601);
    expect(await service.vouching.issueVouch({ voucherPersonId, target: { kind: "person", personId: target.personId } }))
      .toMatchObject({ ok: true });
    await service.sql.begin(async tx => {
      await tx`select set_config('app.app_id', 'friendship', true)`;
      const snapshot = await loadSnapshot(tx, clock.now(), { app: "friendship" });
      await tx`insert into platform.signup_eligibility (person_id, initial_minor_age, eligible_at)
        values (${voucherPersonId}::uuid, 15, ${new Date(Date.UTC(2029, 5, 1, 12))})`;
      const evaluation = await service.vouching.evaluateSnapshotAccess(tx, "friendship", snapshot);
      expect(evaluation?.accessByMember.get(target.memberId)).toMatchObject({ canEnterMatching: false, activeVoucherIds: [] });
      await tx`delete from platform.signup_eligibility where person_id = ${voucherPersonId}::uuid`;
    });
  });
});
