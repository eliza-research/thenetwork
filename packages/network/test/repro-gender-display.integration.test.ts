import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { MINUTE, SimClock } from "@thenetwork/core";
import { signBlooioPayload } from "../../blooio/src/blooio/webhook.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService, WEBHOOK_PATH } from "../service/service.ts";
import { simulatedServiceJudge } from "../../engine/src/reviewJudge.ts";
import { START } from "./mini.ts";

const T = 300_000;
const SECRET = "whsec_gender_display";
const KAI = "+12125550191", SAM = "+12125550192";

let url: string;
let sql: SQL;
let svc: NetworkService | undefined;
let evt = 0;

describe.skipIf(!pgAvailable)("dating: profile display after a gender correction (NetworkService, Postgres)", () => {
  beforeAll(async () => {
    url = await migratedDb("gender_display");
    sql = new SQL({ url, max: 2 });
  }, T);
  afterAll(async () => {
    await svc?.close();
    await sql?.close();
    await dropDb(url);
  });

  const serve = async (instance: string) => {
    await svc?.close();
    const clock = new SimClock(START);
    const s = svc = new NetworkService({
      url, clock, instance, log: () => {}, env: { PLATFORM_ENV: "dev" }, networks: [{ id: "slop:nyc" }],
      webhookSecret: SECRET, network: { seed: 1 }, photoStorage: null, notify: false,
      adapter: () => new DryRunAdapter(() => {}), reviewJudge: simulatedServiceJudge({ exceptions: false }),
    });
    await s.start();
    const text = async (from: string, body: string) => {
      const n = ++evt;
      const raw = JSON.stringify({ id: `evt_${n}`, type: "message.received", api_version: "2026-10-01", created_at: clock.now(), organization_id: "org_test", data: { message_id: `msg_${n}`, sender: from, chat_id: from, text: body, protocol: "imessage" } });
      const res = await s.fetch(new Request(`http://127.0.0.1${WEBHOOK_PATH}`, { method: "POST", headers: { "content-type": "application/json", "x-blooio-signature": signBlooioPayload(SECRET, raw, Math.floor(clock.now() / 1000)) }, body: raw }));
      expect(res.status).toBe(200);
      await res.text();
      clock.advance(MINUTE);
    };
    const lastOutbound = async (e164: string): Promise<string> => {
      const [m] = await sql`select x.body from network.messages x join network.members m on m.id = x.member_id and m.app_id = x.app_id
        join platform.phone_identities p on p.person_id = m.person_id where x.app_id = 'slop' and p.e164 = ${e164}
        and x.direction = 'outbound' order by x.ts desc, x.id desc limit 1`;
      return (m?.body as string | undefined) ?? "";
    };
    const runtime = s.runtimes.get("slop:nyc")!;
    const memberIdOf = async (e164: string) => {
      const [row] = await sql<{ id: string }[]>`select m.id from network.members m join platform.phone_identities p on p.person_id = m.person_id where m.app_id = 'slop' and p.e164 = ${e164}`;
      return row!.id;
    };
    const stored = async (id: string) => {
      const live = await runtime.readState(n => n.exportState());
      const m = live.members.find(x => x.id === id)!;
      return { tags: (m.appTags ?? []).map(t => t.tag), onboarding: m.onboarding as any };
    };
    return { text, lastOutbound, memberIdOf, stored };
  };

  test("a gender correction at the second read-back is shown again for confirmation", async () => {
    const { text, lastOutbound, memberIdOf, stored } = await serve("gender-display");
    const settle = async (e164: string) => {
      const answered: string[] = [];
      for (let i = 0; i < 10; i++) {
        const q = await lastOutbound(e164);
        if (!/\?/.test(q) || answered.includes(q)) break;
        answered.push(q);
        await text(e164, /right\?/.test(q) ? "Yes, that's right." : /shown to people/.test(q) ? "Neither" : /trans people/.test(q) ? "Yes" : "Coffee or a walk.");
      }
      return answered;
    };

    for (const line of ["slop", "Kai, 30", "I'm a woman looking for men, 27 to 38, within 5 miles of 11222"]) await text(KAI, line);
    expect(await lastOutbound(KAI)).toContain("you're a woman");
    await text(KAI, "Yes, but something casual instead.");
    await text(KAI, "Yes");
    const kaiSecond = await lastOutbound(KAI);
    expect(kaiSecond).toContain("you're a woman");
    expect(kaiSecond).toContain("something casual");
    await text(KAI, "I'm a man.");
    const kaiThird = await settle(KAI);
    expect(kaiThird.some(q => q.includes("you're a man") && q.includes("right?"))).toBe(true);
    expect(kaiThird.some(q => q.includes("you're a woman"))).toBe(false);
    const kai = await memberIdOf(KAI);
    const k = await stored(kai);
    expect(k.tags).toContain("romance:is:man");
    expect(k.tags).not.toContain("romance:is:woman");
    expect(k.onboarding.gender?.value).toBe("man");
    expect(k.onboarding.confirmed).toBe(true);
    expect(k.onboarding.matchable).toBe(true);

    for (const line of ["slop", "Sam, 31", "I'm a straight woman, ages 25-35, within 5 miles of 11211"]) await text(SAM, line);
    expect(await lastOutbound(SAM)).toContain("you're a woman looking for men");
    await text(SAM, "Yes, but something casual instead.");
    await text(SAM, "Yes");
    expect(await lastOutbound(SAM)).toContain("you're a woman looking for men");
    await text(SAM, "I'm a man.");
    const samThird = await settle(SAM);
    expect(samThird.some(q => q.includes("you're a man") && q.includes("looking for women"))).toBe(true);
    expect(samThird.some(q => q.includes("looking for men"))).toBe(false);
    const sam = await memberIdOf(SAM);
    const sm = await stored(sam);
    expect(sm.tags).toContain("romance:is:man");
    expect(sm.tags).toContain("romance:seeks:woman");
    expect(sm.tags).not.toContain("romance:seeks:man");
    expect(sm.onboarding.confirmed).toBe(true);
    expect(sm.onboarding.matchable).toBe(true);
  }, T);

  test.each([
    ["34M seeking 28F", "+12125550193", 34, "man", "woman", "Women"],
    ["27f looking for 30m", "+12125550194", 27, "woman", "man", "Men"],
    ["29/f seeking 31/m", "+12125550195", 29, "woman", "man", "Men"],
    ["38m, looking for a 33f", "+12125550196", 38, "man", "woman", "Women"],
    ["34M want a 28F", "+12125550197", 34, "man", "woman", "Women"],
    ["34M seeking someone 28F", "+12125550198", 34, "man", "woman", "Women"],
  ] as const)("the age and letter after a seeking phrase: %s names the match, not the member", async (shorthand, phone, age, own, other, seeks) => {
    const { text, lastOutbound, memberIdOf, stored } = await serve(`seeking-shorthand-${phone}`);
    for (const line of ["slop", `Ana, ${age}`, shorthand, seeks, "25-35", "10 miles", "Williamsburg"]) await text(phone, line);
    const readBack = await lastOutbound(phone);
    expect(readBack).toContain(`you're a ${own}`);
    expect(readBack).not.toContain(`you're a ${other}`);
    const m = await stored(await memberIdOf(phone));
    expect(m.tags).toContain(`romance:is:${own}`);
    expect(m.tags).not.toContain(`romance:is:${other}`);
    expect(m.onboarding.age?.value).toBe(age);
  }, T);
});
