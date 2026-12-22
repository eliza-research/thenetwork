import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { APPS } from "../../platform/src/apps.ts";
import { NetworkService } from "../service/service.ts";

describe.skipIf(!pgAvailable)("vouching savepoints", () => {
  const logs: string[] = [];
  const voucher = randomUUID();
  let url: string;
  let service: NetworkService;

  beforeAll(async () => {
    url = await migratedDb("vouch_savepoints");
    service = new NetworkService({
      url, clock: new SimClock(Date.UTC(2026, 11, 5, 16)), log: line => logs.push(line),
      env: { PLATFORM_ENV: "dev" }, photoStorage: null,
      networks: [{ id: "friendship:nyc", matchingEnabled: false }],
    });
    await service.start();
    await service.sql`insert into platform.people (id, lowest_age) values (${voucher}, 30)`;
    await service.sql`alter table platform.member_vouch_ledger add constraint reject_credit
      check (event_kind <> 'clean_meetup_earned')`;
  });

  beforeEach(() => {
    service.vouching.setMode("soft_priority_vouch");
    logs.length = 0;
  });

  afterAll(async () => {
    await service?.close();
    if (url) await dropDb(url);
  });

  async function join(e164: string) {
    const app = APPS.friendship;
    const result = await service.accounts.join(app, { e164, personId: null }, {
      firstName: "Ada", age: 29, homeCity: "nyc", consent: { sms: true, wording: app.consent.text },
    });
    expect(result.ok).toBe(true);
    const person = (await service.accounts.personFor(e164))!;
    return (await service.people.getMembership(person.id, app.id))!;
  }

  test("a duplicate vouch code retries and commits both standing rows", async () => {
    const { sql, vouching } = service;
    const person = randomUUID();
    await sql.begin(async tx => {
      await tx`insert into platform.people (id, lowest_age) values (${person}, 29)`;
      await tx`insert into platform.member_vouch_standing (person_id, vouch_code) values (${voucher}, 'CODEA2')`;
      await tx`create temporary sequence code_attempt start 2`;
      await tx`create function pg_temp.force_code() returns trigger language plpgsql as $$
        begin
          new.vouch_code := 'CODEA' || nextval('code_attempt');
          return new;
        end $$`;
      await tx`create trigger force_code before insert on platform.member_vouch_standing
        for each row execute function pg_temp.force_code()`;
      expect(await vouching.ensureVouchCode(person, tx)).toBe("CODEA3");
      await tx`drop trigger force_code on platform.member_vouch_standing`;
    });
    expect(await sql`select vouch_code from platform.member_vouch_standing order by vouch_code`)
      .toEqual([{ vouch_code: "CODEA2" }, { vouch_code: "CODEA3" }]);
  });

  test("createMember commits the member and leaves the invitation transaction usable after binding fails", async () => {
    const phone = "+12125550181";
    const member = await join(phone);
    const rt = service.runtimeFor("friendship")!;
    await rt.scoped(async tx => {
      await tx`insert into platform.member_vouches (id, voucher_person_id, vouchee_phone_hash)
        values (${randomUUID()}, ${voucher}, ${service.accounts.phoneHash(phone)})`;
      await tx`alter table platform.member_vouches add constraint reject_binding check (vouchee_person_id is null)`;
      expect(await service.createMember(rt, member, { firstName: "Ava", age: 29, recordedAge: 29 }, { tx })).toBe(true);
      expect(await tx`select vouchee_person_id from platform.member_vouches`).toEqual([{ vouchee_person_id: null }]);
    });
    expect(logs.some(line => line.includes("reject_binding"))).toBe(true);
    expect(await rt.scoped(tx => tx`select name from network.members where id = ${member.memberId}`)).toEqual([{ name: "Ava" }]);
  });

  test.each(["soft_priority_vouch", "off"] as const)("clean attendance commits reliability with vouching %s", async mode => {
    const enabled = mode !== "off";
    service.vouching.setMode(mode);
    const { memberId, personId } = await join(enabled ? "+12125550182" : "+12125550183");
    await service.runtimeFor("friendship")!.unitOfWork(net => {
      const stage = net["opts"].onReliabilityChange!;
      stage({ memberId, kind: "confirmed_no_show" });
      stage({ memberId, kind: "clean_attendance" });
    });
    expect(logs.some(line => line.includes("reject_credit"))).toBe(enabled);
    expect(await service.accounts.getMemberReliability(personId)).toMatchObject({ cleanStreak: 1 });
    expect(await service.sql`select 1 from platform.member_vouch_standing where person_id = ${personId}`).toHaveLength(0);
  });
});
