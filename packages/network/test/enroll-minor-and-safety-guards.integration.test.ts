import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { MINUTE, SimClock } from "@thenetwork/core";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { APPS } from "../../platform/src/apps.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { START } from "./mini.ts";

describe.skipIf(!pgAvailable)(`spec/textEnrollment.md, "A current Network member's answer controls other-app enrollment"`, () => {
  const clock = new SimClock(START);
  const connect = "https://ntwrk.party/connect";
  let url: string, service: NetworkService;
  let phoneSeq = 10, messageSeq = 0;

  beforeAll(async () => {
    url = await migratedDb("enroll_guards");
    service = new NetworkService({
      url, clock, env: { PLATFORM_ENV: "dev" }, photoStorage: null, log: () => {},
      networks: ["ntwrk", "friendship", "love", "career"].map(app => ({ id: `${app}:nyc`, matchingEnabled: false })),
      network: { seed: 1 }, adapter: () => new DryRunAdapter(() => {}),
    });
    await service.start();
  }, 120_000);

  afterAll(async () => {
    await service?.close();
    if (url) await dropDb(url);
  });

  async function offer() {
    const phone = `+121255501${++phoneSeq}`;
    const send = async (text: string) => {
      clock.advance(MINUTE);
      return service.inbound({
        kind: "message", channel: "sim", messageId: `enroll-${++messageSeq}`, from: phone, to: null,
        chatId: phone, isGroup: false, text, mediaUrls: [], transport: "imessage", receivedAt: clock.now(),
      });
    };
    expect(await send("JOIN NETWORK")).toBe("join_asked");
    expect(await send("Ari, 25, New York")).toBe("joined");
    const person = await service.accounts.personFor(phone);
    if (!person) throw new Error("Missing Network person");
    const membership = await service.people.getMembership(person.id, "ntwrk");
    if (!membership) throw new Error("Missing Network membership");
    const { personId, memberId } = membership;
    const pending = () => service.people.getPending(service.accounts.phoneHash(phone), "looking_for", "ntwrk");
    expect(await pending()).toBeDefined();

    async function answer(text: string, expected: string[], outcome: "handled" | "held") {
      expect(await send(text)).toBe(outcome);
      const members = await service.sql<{ app_id: string }[]>`select app_id from network.members
        where person_id = ${personId} and app_id <> 'ntwrk' order by app_id`;
      const grants = await service.sql<{ app_id: string }[]>`select app_id from platform.consent_events
        where e164 = ${phone} and source = 'looking_for' order by app_id`;
      expect(members.map(row => row.app_id)).toEqual(expected);
      expect(grants.map(row => row.app_id)).toEqual(expected);
      const replies = await service.sql<{ body: string }[]>`select body from network.messages
        where member_id = ${memberId} and direction = 'outbound' and ts >= ${new Date(clock.now())}`;
      return replies.map(row => row.body).join(" ");
    }
    return { phone, person, membership, memberId, personId, pending, answer };
  }

  test("an adult can join the requested apps and get the Connect link after a reviewed membership was removed", async () => {
    const { phone, answer } = await offer();
    const old = await service.accounts.invite(APPS.career, phone);
    if (!old) throw new Error("Missing Career invite");
    await service.people.putMembership({ ...old, state: "removed", review: "recycled_number" });
    expect(await answer("dating and friendship", ["friendship", "love"], "handled")).toContain(connect);
  });

  test.each(["open minor signal", "runtime age doubt", "confirmed age failure", "carried age failure"])(
    "%s permits friendship only and omits the Connect link despite an adult age", async reason => {
      const { phone, person, memberId, personId, pending, answer } = await offer();
      if (reason === "open minor signal") {
        await service.sql`insert into platform.person_minor_signals (person_id, at) values (${personId}, ${new Date(clock.now())})`;
        expect(await service.people.minorSignalOpen(personId)).toBe(true);
      } else if (reason === "runtime age doubt") {
        await service.main.unitOfWork(n => { n.member(memberId).ageConflict = true; });
        expect(await service.main.readState(n => n.ageInDoubt(memberId))).toBe(true);
      } else if (reason === "confirmed age failure") {
        expect(await service.verify({
          id: "fixture-staff", roles: ["safety"], grants: [{ role: "safety", app: "ntwrk" }], via: "sso",
        }, service.main, memberId, "age", "fail", "Fixture age check")).toEqual({ ok: true });
      } else {
        await service.sql`insert into platform.age_check_carryovers (person_id, app_id) values (${personId}, 'friendship')`;
      }
      expect((await service.accounts.knownAges(phone, person)).effective).toBe(25);
      const reply = await answer(reason === "open minor signal" ? "dating and friendship" : "all three", ["friendship"], "handled");
      expect(reply).toMatch(/friends/i);
      expect(reply).not.toContain(connect);
      expect((await service.people.memberships(personId)).map(m => m.app)).toEqual(["friendship", "ntwrk"]);
      expect(await pending()).toBeUndefined();
    });

  test.each(["trust hold", "quarantine", "staff hold", "Network review", "other app review", "paused", "phone hold", "deleted"])(
    "%s blocks every app before enrollment", async reason => {
      const { phone, membership, memberId, personId, pending, answer } = await offer();
      if (reason === "trust hold") {
        await service.main.unitOfWork(n => n.trust.add(memberId, clock.now(), "staff_hold", 6));
      } else if (reason === "quarantine") {
        await service.accounts.recordSafetyQuarantine(personId, "review", "ntwrk");
      } else if (reason === "staff hold") {
        await service.sql`insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at)
          values (${personId}, 'ntwrk', gen_random_uuid(), ${new Date(clock.now())})`;
      } else if (reason === "Network review") {
        await service.people.putMembership({ ...membership, review: "recycled_number" });
      } else if (reason === "other app review") {
        const other = await service.accounts.invite(APPS.career, phone);
        if (!other) throw new Error("Missing Career invite");
        await service.people.putMembership({ ...other, review: "recycled_number" });
      } else if (reason === "paused") {
        await service.people.putMembership({ ...membership, state: "paused" });
      } else if (reason === "phone hold") {
        await service.people.setPhoneHold(phone, "recycled_number", clock.now());
      } else {
        await service.sql`update platform.people set deleted_at = ${new Date(clock.now())} where id = ${personId}`;
      }
      const before = await service.people.memberships(personId);
      expect(await answer("dating and friendship", [], "held")).toBe("");
      expect(await service.people.memberships(personId)).toEqual(before);
      expect(await pending()).toBeDefined();
    });
});
