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
  let url: string, sql: SQL, service: NetworkService, seq = 0;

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

  test.each([["I'm 15", 15], ["im 16 btw", 16], ["I'm in 9th grade", 14]])("%s from a member who joined at 29 is stored, ends dating and refuses every other app", async (line, age) => {
    const phone = await datingMember(age);
    expect(await stored(phone)).toEqual({ age: 29, phoneAge: 29, domains: ["love"] });
    expect(await text(phone, line)).toBe("handled");
    expect(await stored(phone)).toEqual({ age, phoneAge: age, domains: [] });
    expect(await text(phone, "friends.help")).toBe("under_age");
    await text(phone, "Ana, 29");
    expect(await text(phone, "friends.help")).toBe("under_age");
    expect(await text(phone, "Ana, 29")).toBe("under_age");
    expect(await stored(phone)).toEqual({ age, phoneAge: age, domains: [] });
  });

  test.each([["I'm 15 minutes away"], ["my son is 15"], ["I'm 29"], ["I taught 9th grade for years"], ["I'm looking for 15 people for a picnic"]].map((row, n) => [row[0]!, n] as const))(
    "%s keeps an adult member's age and dating", async (line, n) => {
      const phone = await datingMember(50 + n);
      await text(phone, line);
      expect(await stored(phone)).toEqual({ age: 29, phoneAge: 29, domains: ["love"] });
      expect(await text(phone, "friends.help")).toBe("join_asked");
      expect(await text(phone, "yes")).toBe("joined");
    });
});
