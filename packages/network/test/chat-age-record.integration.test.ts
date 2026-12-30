// spec/memberAge.md, "Commit a stated age before projecting it across apps"
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { MINUTE, SimClock, UNDER_18_AGE_DECLINE } from "@thenetwork/core";
import { TURN_PATH } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { signBlooioPayload } from "../../blooio/src/blooio/webhook.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { DryRunAdapter, type DirectKind, type Outbound } from "../service/channel.ts";
import { NetworkService, WEBHOOK_PATH } from "../service/service.ts";
import { START } from "./mini.ts";

const SECRET = "whsec_chat_age";
const TURN_SECRET = "chat-age-turn-secret-chat-age-turn-secret";
const APP_LIST = ["ntwrk", "love", "friendship", "career"] as const;

describe.skipIf(!pgAvailable)("an age a member states in the chat (Postgres)", () => {
  const clock = new SimClock(START);
  let url: string, sql: SQL, service: NetworkService, seq = 0, members = 0;
  const repliesByPhone = new Map<string, string[]>();

  function recordReply(to: string | undefined, body: string) {
    if (!to) return;
    repliesByPhone.set(to, [...(repliesByPhone.get(to) ?? []), body]);
  }

  beforeAll(async () => {
    url = await migratedDb("chat_age_record");
    sql = new SQL({ url, max: 2 });
    service = new NetworkService({
      url, clock, instance: "chat-age", log: () => {}, env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: TURN_SECRET },
      networks: APP_LIST.map(app => ({ id: `${app}:nyc`, matchingEnabled: false })),
      tokens: "admin:adm-tok", webhookSecret: SECRET, network: { seed: 1 },
      adapter: () => {
        const adapter = new DryRunAdapter(() => {});
        const deliver = adapter.deliver.bind(adapter);
        adapter.deliver = async (msgs: Outbound[]) => {
          for (const m of msgs) recordReply(m.to, m.body);
          return deliver(msgs);
        };
        const direct = adapter.direct.bind(adapter);
        adapter.direct = async (to: string, body: string, id: string, kind: DirectKind) => {
          recordReply(to, body);
          return direct(to, body, id, kind);
        };
        return adapter;
      },
    });
    await service.start();
  });
  afterAll(async () => {
    await service?.close();
    await sql?.close();
    if (url) await dropDb(url);
  });

  function takeReplies(phone: string): string[] {
    const out = repliesByPhone.get(phone) ?? [];
    repliesByPhone.delete(phone);
    return out;
  }

  async function signedTurn(from: string, body: string): Promise<{ outcome: string; replies: string[] }> {
    const id = `turn_${++seq}`;
    const payload = JSON.stringify({ channel: "blooio", transport: "imessage", from, to: null, receivedAt: clock.now(), messageId: id, text: body });
    const headers = { "content-type": "application/json", ...await svcSign(TURN_SECRET, { method: "POST", path: TURN_PATH, id, body: payload, nowS: Math.floor(clock.now() / 1000) }) };
    const response = await service.fetch(new Request(`http://127.0.0.1${TURN_PATH}`, { method: "POST", headers, body: payload }));
    expect(response.status).toBe(200);
    clock.advance(MINUTE);
    const data = await response.json() as { outcome: string; replies?: string[] };
    return { outcome: data.outcome, replies: data.replies ?? [] };
  }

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
    ["born 2009", 16], ["my birth year is 2013", 13], ["cuz I was born in 2011", 14], ["yo nací en 2011", 14]])("%s from a member who joined at 29 immediately replies with the 18+ refusal, stores the age, ends dating and refuses every other app", async (line, age) => {
    const phone = await datingMember(++members);
    takeReplies(phone);
    expect(await stored(phone)).toEqual({ age: 29, phoneAge: 29, domains: ["love"] });
    expect(await text(phone, line)).toBe("handled");
    const firstReplies = takeReplies(phone);
    expect(firstReplies).toEqual(["Thanks for your interest in slop.date. You need to be at least 18 to join, so we can't sign you up."]);
    expect(await stored(phone)).toEqual({ age, phoneAge: age, domains: [] });
    expect(await text(phone, "friends.help")).toBe("under_age");
    await text(phone, "Ana, 29");
    expect(await text(phone, "friends.help")).toBe("under_age");
    expect(await text(phone, "Ana, 29")).toBe("under_age");
    expect(await stored(phone)).toEqual({ age, phoneAge: age, domains: [] });
  });

  test("signed turn: 'I'm 15' immediately returns the polite 18+ refusal on that first text on both slop.date and The Network, while 'I'm 15 minutes away' and 'my son is 15' do not", async () => {
    // 1. slop.date member says "I'm 15"
    const lovePhone = `+16465557901`;
    expect((await signedTurn(lovePhone, "slop.date")).outcome).toBe("handled");
    expect((await signedTurn(lovePhone, "Kai, 1996, 11211")).outcome).toBe("handled");
    expect(await stored(lovePhone)).toEqual({ age: 29, phoneAge: 29, domains: ["love"] });
    const loveFirst = await signedTurn(lovePhone, "I'm 15");
    expect(loveFirst.outcome).toBe("handled");
    expect(loveFirst.replies).toEqual(["Thanks for your interest in slop.date. You need to be at least 18 to join, so we can't sign you up."]);
    expect(await stored(lovePhone)).toEqual({ age: 15, phoneAge: 15, domains: [] });

    // 2. Main-line (ntwrk) member who picked friends and dating says "I'm 15"
    const hubPhone = `+16465557902`;
    expect((await signedTurn(hubPhone, "hello")).outcome).toBe("handled");
    expect((await signedTurn(hubPhone, "Sam, 1995, 11211")).outcome).toBe("handled");
    expect(await stored(hubPhone)).toEqual({ age: 30, phoneAge: 30, domains: [] });
    expect((await signedTurn(hubPhone, "friends and dating")).outcome).toBe("handled");
    expect(await stored(hubPhone)).toEqual({ age: 30, phoneAge: 30, domains: ["friendship", "love"] });
    const hubFirst = await signedTurn(hubPhone, "I'm 15");
    expect(hubFirst.outcome).toBe("handled");
    expect(hubFirst.replies).toEqual([UNDER_18_AGE_DECLINE]);
    // Under-18 age is stored on the person + phone floor, dating ("love") is disabled,
    // and person_minor_signals is set so matching/introductions stay blocked across every app.
    expect(await stored(hubPhone)).toEqual({ age: 15, phoneAge: 15, domains: ["friendship"] });
    const [hubSignal] = await sql<{ has_signal: boolean }[]>`select exists(
      select 1 from platform.person_minor_signals s join platform.phone_identities ph on ph.person_id = s.person_id where ph.e164 = ${hubPhone}
    ) as has_signal`;
    expect(hubSignal?.has_signal).toBe(true);
    const hubOtherApp = await signedTurn(hubPhone, "peon.biz");
    expect(hubOtherApp.replies).toEqual(["Thanks for your interest in peon.biz. You need to be at least 18 to join, so we can't sign you up."]);

    // 3. Adult control phrases do NOT trigger an 18+ refusal or lower the stored age
    for (const [offset, phrase] of [[3, "I'm 15 minutes away"], [4, "my son is 15"]] as const) {
      const adultPhone = `+1646555790${offset}`;
      expect((await signedTurn(adultPhone, "slop.date")).outcome).toBe("handled");
      expect((await signedTurn(adultPhone, "Maya, 1996, 11211")).outcome).toBe("handled");
      const res = await signedTurn(adultPhone, phrase);
      expect(res.replies.join(" ")).not.toContain("at least 18");
      expect(await stored(adultPhone)).toEqual({ age: 29, phoneAge: 29, domains: ["love"] });
    }
  });

  test.each([["I'm 15 minutes away"], ["my son is 15"], ["I'm 29"], ["I taught 9th grade for years"], ["I'm looking for 15 people for a picnic"],
    ["my son was born in 2011"], ["I moved here in 2011"], ["born and raised in Queens"], ["my company was born in 2011"], ["I was born in 1997"], ["I was born in 1990"], ["we met in 2011"], ["I'm class of 2029"],
    ["I was born in Ohio. In 2010 I moved to New York"], ["I was born in Puerto Rico.\nIn 2011 we moved here"], ["I was born in the Bronx. In 2013 I finished college"], ["My birthday is in May. In 2012 I started climbing"],
    ["I was born in Ohio\nIn 2010 I moved here"], ["i was born in ohio in 2010 my husband and i moved to nyc"], ["I was born in India in 2012 my parents brought me here"], ["I was born in Ohio in 2012 my job brought me to NYC"],
    ["nací en Bogotá llegué aquí en 2010"], ["naci en mexico tuve a mi hijo en 2012"], ["I was born in Ohio quit drinking in 2012"], ["if only I was born in 2010"], ["no nací en 2010"], ["my friend jokes I was born in 2010"],
    ["i was born in ohio in 2010 moved to new york"], ["I'm 29. I was born in Ohio in 2010 my husband and I moved here"]].map((row, n) => [row[0]!, n] as const))(
    "%s keeps an adult member's age and dating", async (line, n) => {
      const phone = await datingMember(50 + n);
      takeReplies(phone);
      await text(phone, line);
      expect(takeReplies(phone).join(" ")).not.toContain("at least 18");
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
