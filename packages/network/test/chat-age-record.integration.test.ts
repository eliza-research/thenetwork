// spec/memberAge.md, "Commit a stated age before projecting it across apps"
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { MINUTE, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { signBlooioPayload } from "../../blooio/src/blooio/webhook.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService, WEBHOOK_PATH } from "../service/service.ts";
import { START } from "./mini.ts";

const SECRET = "whsec_chat_age";
const APP_LIST = ["ntwrk", "love", "friendship", "career"] as const;

describe.skipIf(!pgAvailable)("an age a member states in the chat (Postgres)", () => {
  const clock = new SimClock(START);
  let url: string, sql: SQL, service: NetworkService, seq = 0, members = 0;

  beforeAll(async () => {
    url = await migratedDb("chat_age_record");
    sql = new SQL({ url, max: 2 });
    service = new NetworkService({
      url, clock, instance: "chat-age", log: () => {}, env: { PLATFORM_ENV: "dev" },
      networks: APP_LIST.map(app => ({ id: `${app}:nyc`, matchingEnabled: false })),
      tokens: "admin:adm-tok", webhookSecret: SECRET, network: { seed: 1 }, adapter: () => new DryRunAdapter(() => {}),
    });
    await service.start();
  });
  afterAll(async () => {
    await service?.close();
    await sql?.close();
    if (url) await dropDb(url);
  });

  async function text(from: string, body: string): Promise<string> {
    const id = ++seq;
    const raw = JSON.stringify({ id: `evt_${id}`, type: "message.received", api_version: "2026-10-01", created_at: clock.now(), organization_id: "org_test",
      data: { message_id: `msg_${id}`, sender: from, chat_id: from, text: body, protocol: "imessage" } });
    const response = await service.fetch(new Request(`http://127.0.0.1${WEBHOOK_PATH}`, {
      method: "POST", headers: { "content-type": "application/json", "x-blooio-signature": signBlooioPayload(SECRET, raw, Math.floor(clock.now() / 1000)) }, body: raw,
    }));
    expect(response.status).toBe(200);
    clock.advance(MINUTE);
    return (await response.json() as { result: string }).result;
  }

  async function datingMember(n: number): Promise<string> {
    const phone = `+16465557${String(100 + n)}`;
    expect(await text(phone, "slop.date")).toBe("join_asked");
    expect(await text(phone, "Ana, 29")).toBe("joined");
    return phone;
  }

  async function stored(phone: string) {
    const [person] = await sql<{ id: string; lowest_age: number; floor: number }[]>`select p.id::text as id, p.lowest_age, f.lowest_age as floor
      from platform.people p join platform.phone_identities ph on ph.person_id = p.id join platform.age_floor f on f.phone_hash = p.phone_hash where ph.e164 = ${phone}`;
    const domains = await sql<{ domain: string }[]>`select domain from platform.member_domains where person_id = ${person!.id}::uuid and enabled order by domain`;
    return { age: person!.lowest_age, phoneAge: person!.floor, domains: domains.map(d => d.domain) };
  }

  const apps = async (phone: string) => (await sql<{ app: string }[]>`select m.app_id as app from platform.memberships m join platform.phone_identities p on p.person_id = m.person_id
    where p.e164 = ${phone} and m.state = 'active' order by m.app_id`).map(row => row.app);

  test.each([["I'm 15", 15], ["im 16 btw", 16], ["I'm in 9th grade", 14], ["i was born in 2011", 14], ["I was actually born May 2010", 15],
    ["born 2009", 16], ["my birth year is 2013", 13], ["cuz I was born in 2011", 14], ["yo nací en 2011", 14]])("%s from a member who joined at 29 is stored, ends dating and refuses every other app", async (line, age) => {
    const phone = await datingMember(++members);
    expect(await stored(phone)).toEqual({ age: 29, phoneAge: 29, domains: ["love"] });
    expect(await text(phone, line)).toBe("handled");
    expect(await stored(phone)).toEqual({ age, phoneAge: age, domains: [] });
    expect(await text(phone, "friends.help")).toBe("under_age");
    await text(phone, "Ana, 29");
    expect(await text(phone, "friends.help")).toBe("under_age");
    expect(await text(phone, "Ana, 29")).toBe("under_age");
    expect(await stored(phone)).toEqual({ age, phoneAge: age, domains: [] });
  });

  test.each([["I'm 15 minutes away"], ["my son is 15"], ["I'm 29"], ["I taught 9th grade for years"], ["I'm looking for 15 people for a picnic"],
    ["my son was born in 2011"], ["I moved here in 2011"], ["born and raised in Queens"], ["my company was born in 2011"], ["I was born in 1997"], ["I was born in 1990"], ["we met in 2011"], ["I'm class of 2029"],
    ["I was born in Ohio. In 2010 I moved to New York"], ["I was born in Puerto Rico.\nIn 2011 we moved here"], ["I was born in the Bronx. In 2013 I finished college"], ["My birthday is in May. In 2012 I started climbing"],
    ["I was born in Ohio\nIn 2010 I moved here"], ["i was born in ohio in 2010 my husband and i moved to nyc"], ["I was born in India in 2012 my parents brought me here"], ["I was born in Ohio in 2012 my job brought me to NYC"],
    ["nací en Bogotá llegué aquí en 2010"], ["naci en mexico tuve a mi hijo en 2012"], ["I was born in Ohio quit drinking in 2012"], ["if only I was born in 2010"], ["no nací en 2010"], ["my friend jokes I was born in 2010"],
    ["i was born in ohio in 2010 moved to new york"], ["I'm 29. I was born in Ohio in 2010 my husband and I moved here"]].map((row, n) => [row[0]!, n] as const))(
    "%s keeps an adult member's age and dating", async (line, n) => {
      const phone = await datingMember(50 + n);
      await text(phone, line);
      expect(await stored(phone)).toEqual({ age: 29, phoneAge: 29, domains: ["love"] });
      expect(await text(phone, "friends.help")).toBe("join_asked");
      expect(await text(phone, "yes")).toBe("joined");
    });

  // spec/textEnrollment.md, "Confirm age before creating a member"
  test.each([["I was born in 2010", 15], ["I'm 15", 15], ["my birthday is May 5 2010", 16], ["yes, I'm 16", 16], ["yes! I was born in 2009", 16], ["I am 12 years old", 13]].map((row, n) => [...row, n] as [string, number, number]))(
    "%s while an app offer is open is stored first, so the offer is refused", async (line, age, n) => {
      const phone = await datingMember(80 + n);
      expect(await text(phone, "peon.biz")).toBe("join_asked");
      expect(await text(phone, line)).toBe("under_age");
      expect(await stored(phone)).toEqual({ age, phoneAge: age, domains: [] });
      expect(await text(phone, "yes")).not.toBe("joined");
      expect(await text(phone, "peon.biz")).toBe("under_age");
      expect(await text(phone, "yes")).not.toBe("joined");
      expect(await apps(phone)).toEqual(["love"]);
      expect(await stored(phone)).toEqual({ age, phoneAge: age, domains: [] });
      const [member] = await sql<{ age: number }[]>`select m.age from network.members m join platform.memberships p on p.app_id = m.app_id and p.member_id = m.id
        join platform.phone_identities ph on ph.person_id = p.person_id where ph.e164 = ${phone} and m.app_id = 'love'`;
      expect(member!.age).toBe(age);
    });

  test("an age in the text that names one more app is stored before the offer is made", async () => {
    const phone = await datingMember(90);
    expect(await text(phone, "peon.biz, I was born in 2010")).toBe("under_age");
    expect(await stored(phone)).toEqual({ age: 15, phoneAge: 15, domains: [] });
    expect(await text(phone, "yes")).not.toBe("joined");
    expect(await apps(phone)).toEqual(["love"]);
  });

  test("a year that leaves 17 or 18 while an app offer is open counts as 17", async () => {
    const phone = await datingMember(91);
    expect(await text(phone, "peon.biz")).toBe("join_asked");
    await text(phone, "I was born in 2008");
    expect(await stored(phone)).toEqual({ age: 17, phoneAge: 17, domains: [] });
    expect(await text(phone, "yes")).not.toBe("joined");
    expect(await apps(phone)).toEqual(["love"]);
  });

  test.each([["I was born in 1997"], ["I'm 29"], ["my son is 15"], ["my son was born in 2010"], ["I was born in Ohio. In 2010 I moved to New York"], ["I moved here in 2010"], ["what is it?"]].map((row, n) => [row[0]!, n] as const))(
    "%s while an app offer is open keeps an adult member's age, dating and offer", async (line, n) => {
      const phone = await datingMember(100 + n);
      expect(await text(phone, "peon.biz")).toBe("join_asked");
      await text(phone, line);
      expect(await stored(phone)).toEqual({ age: 29, phoneAge: 29, domains: ["love"] });
      expect(await text(phone, "yes")).toBe("joined");
      expect(await apps(phone)).toEqual(["career", "love"]);
      expect(await stored(phone)).toEqual({ age: 29, phoneAge: 29, domains: ["career", "love"] });
    });
});
