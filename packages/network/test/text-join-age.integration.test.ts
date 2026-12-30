// spec/textEnrollment.md, "Story: Tell a teen what the text line does with their age"
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { DAY, HOUR, MINUTE, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { signBlooioPayload } from "../../blooio/src/blooio/webhook.ts";
import { dropTestDb, pgAvailable, testDb } from "../../db/test/pg.ts";
import { APPS, type AppId } from "../../platform/src/apps.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService, WEBHOOK_PATH } from "../service/service.ts";
import { brandOf, copyFor } from "../src/copy.ts";
import { START } from "./mini.ts";

const T = 300_000;
const SECRET = "whsec_shared", APP_SECRET = "whsec_app";
const NETS = [{ id: "ntwrk:nyc" }, { id: "friendship:nyc" }, { id: "love:nyc", matchingEnabled: false }, { id: "career:nyc", matchingEnabled: false }];

let url: string;
let sql: SQL;
let phoneSeq = 0;
let evt = 0;
const open: NetworkService[] = [];
const newPhone = () => `+121255502${String(10 + ++phoneSeq).padStart(2, "0")}`;

function service(clock: SimClock, apps = APPS, env: Record<string, string> = { PLATFORM_ENV: "dev", NETWORK_ALLOW_MINORS: "1" }) {
  const directs: { app: string; to: string; body: string }[] = [];
  const s = new NetworkService({
    url, clock, instance: "text-join-age", log: () => {}, env, networks: NETS, apps,
    tokens: "admin:adm-tok,reviewer:rev-tok", webhookSecret: SECRET, webhookSecrets: { friendship: APP_SECRET, love: APP_SECRET },
    network: { seed: 1 },
    adapter: (_net, rt) => {
      const a = new DryRunAdapter(() => {});
      a.direct = async (to, body) => { directs.push({ app: rt.app.id, to, body }); return "dry_run"; };
      return a;
    },
  });
  open.push(s);
  return { s, directs };
}

async function text(s: NetworkService, clock: SimClock, from: string, body: string, o: { app?: AppId; line?: string } = {}) {
  const n = ++evt;
  const raw = JSON.stringify({ id: `evt_${n}`, type: "message.received", api_version: "2026-10-01", created_at: clock.now(), organization_id: "org_test",
    data: { message_id: `msg_${n}`, sender: from, chat_id: from, text: body, protocol: "imessage", ...(o.line ? { recipient: o.line } : {}) } });
  const res = await s.fetch(new Request(`http://127.0.0.1${WEBHOOK_PATH}${o.app ? `/${o.app}` : ""}`, {
    method: "POST", headers: { "content-type": "application/json", "x-blooio-signature": signBlooioPayload(o.app ? APP_SECRET : SECRET, raw, Math.floor(clock.now() / 1000)) }, body: raw,
  }));
  expect(res.status).toBe(200);
  clock.advance(MINUTE);
  return (await res.json()).result as string;
}

const memberAge = async (app: AppId, e164: string) =>
  (await sql`select m.age from network.members m join platform.phone_identities ph on ph.person_id = m.person_id where m.app_id = ${app} and ph.e164 = ${e164}`)[0]?.age as number | undefined;
const personLowest = async (e164: string) =>
  (await sql`select p.lowest_age from platform.people p join platform.phone_identities ph on ph.person_id = p.id where ph.e164 = ${e164}`)[0]?.lowest_age as number | undefined;
const membershipId = async (app: AppId, e164: string) =>
  (await sql`select ms.member_id from platform.memberships ms join platform.phone_identities ph on ph.person_id = ms.person_id where ms.app_id = ${app} and ph.e164 = ${e164}`)[0]?.member_id as string | undefined;
const pendingJoins = async () => (await sql`select count(*)::int as n from platform.pending_texts where kind = 'join'`)[0].n as number;

describe.skipIf(!pgAvailable)("text join and age through the inbound path (Postgres)", () => {
  beforeAll(async () => {
    url = await testDb();
    sql = new SQL({ url, max: 2 });
  }, T);
  afterEach(async () => { for (const s of open.splice(0)) await s.close().catch(() => {}); });
  afterAll(async () => {
    for (const s of open) await s.close().catch(() => {});
    await sql?.close();
    await dropTestDb();
  });
  const fresh = async () => { await testDb(); };

  test("JA-1 spec/textEnrollment.md, \"Confirm age before creating a member\": an age sent with no name outlives the pending join, so a later older age joins at the lowest age", async () => {
    await fresh();
    const clock = new SimClock(START);
    const { s, directs } = service(clock);
    const p = newPhone();
    expect(await text(s, clock, p, "15", { app: "love" })).toBe("join_asked");
    expect(directs.at(-1)!.body).toBe(copyFor(brandOf(APPS.love)).joinNeedName);
    clock.advance(DAY + HOUR);
    expect(await text(s, clock, p, "Sam 25", { app: "love" })).toBe("joined");
    expect(await personLowest(p)).toBe(15);
    expect(await memberAge("love", p)).toBe(15);
  }, T);

  test("JA-2 spec/textEnrollment.md, \"Confirm age before creating a member\": an allowed age sent with an unsupported home is recorded before the home question", async () => {
    await fresh();
    const clock = new SimClock(START);
    const { s, directs } = service(clock);
    const p = newPhone();
    expect(await text(s, clock, p, "Sam 15, I live in Boston", { app: "friendship" })).toBe("join_asked");
    expect(directs.at(-1)!.body).toMatch(/zip code or city|home city/i);
    expect(await text(s, clock, p, "Sam 25, I live in New York", { app: "friendship" })).toBe("joined");
    expect(await personLowest(p)).toBe(15);
    expect(await memberAge("friendship", p)).toBe(15);
    for (const first of ["Sam 15, Boston", "Sam, 15, Boston"]) {
      const q = newPhone();
      expect(await text(s, clock, q, first, { app: "friendship" })).toBe("join_asked");
      expect(directs.at(-1)!.body).toMatch(/zip code or city|home city/i);
      expect(await text(s, clock, q, "Sam 25, New York", { app: "friendship" })).toBe("joined");
      expect([first, await personLowest(q), await memberAge("friendship", q)]).toEqual([first, 15, 15]);
    }
  }, T);

  test("JA-1 spec/textEnrollment.md, \"A join needs permission to enter this app\": an age sent to an invite-only app is recorded before the invite-only reply", async () => {
    await fresh();
    const clock = new SimClock(START);
    const { s, directs } = service(clock, { ...APPS, ntwrk: { ...APPS.ntwrk, joinMode: "invite" } });
    const NLINE = "+12125550778";
    await sql`insert into platform.app_lines (line_e164, app_id, city, provider, env) values (${NLINE}, 'ntwrk', 'nyc', 'blooio', 'dev')`;
    const p = newPhone();
    expect(await text(s, clock, p, "Sam 15", { line: NLINE })).toBe("invite_only");
    expect(directs.at(-1)!.body).toBe(APPS.ntwrk.brand.inviteOnly);
    expect(await pendingJoins()).toBe(0);
    expect(await text(s, clock, p, "Sam 25", { app: "friendship" })).toBe("joined");
    expect(await personLowest(p)).toBe(15);
    expect(await memberAge("friendship", p)).toBe(15);
  }, T);

  test("JA-7 spec/textEnrollment.md, \"Confirm age before creating a member\": a number whose recorded age is under 13 and that sends no age gets the kind decline and nothing is stored", async () => {
    await fresh();
    const clock = new SimClock(START);
    const { s, directs } = service(clock);
    const p = newPhone();
    expect(await text(s, clock, p, "Lu 12")).toBe("under_age");
    expect(await text(s, clock, p, "hi")).toBe("under_age");
    expect(await text(s, clock, p, "hello?")).toBe("under_age");
    expect(directs.filter(d => d.to === p).map(d => d.body)).toEqual([APPS.ntwrk.brand.underAge]);
    expect(await text(s, clock, p, "Sam", { app: "friendship" })).toBe("under_age");
    expect(directs.at(-1)!.body).toBe(APPS.friendship.brand.underAge);
    expect(await text(s, clock, p, "Lu 11", { app: "friendship" })).toBe("under_age");
    expect(directs.filter(d => d.to === p && d.app === "friendship")).toHaveLength(2);
    clock.advance(DAY);
    expect(await text(s, clock, p, "hi again")).toBe("under_age");
    expect(directs.filter(d => d.to === p && d.app === "ntwrk")).toHaveLength(2);
    expect(await pendingJoins()).toBe(0);
    expect(await sql`select 1 from platform.phone_identities where e164 = ${p}`).toHaveLength(0);
  }, T);

  test("default 18+ launch policy declines ages 13-17 immediately, records the floor, and refuses adult retries", async () => {
    await fresh();
    const clock = new SimClock(START);
    const { s, directs } = service(clock, APPS, { PLATFORM_ENV: "dev" });
    const p = newPhone();
    expect(await text(s, clock, p, "15", { app: "love" })).toBe("under_age");
    expect(directs.at(-1)!.body).toContain("at least 18");
    expect(await text(s, clock, p, "Sam 25", { app: "love" })).toBe("under_age");
    expect(await sql`select 1 from platform.phone_identities where e164 = ${p}`).toHaveLength(0);
    const adult = newPhone();
    expect(await text(s, clock, adult, "20", { app: "love" })).toBe("join_asked");
    clock.advance(DAY + HOUR);
    expect(await text(s, clock, adult, "Sam 25", { app: "love" })).toBe("joined");
    expect(await personLowest(adult)).toBe(20);
    expect(await memberAge("love", adult)).toBe(20);
  }, T);

  test("JA-6 spec/textEnrollment.md, \"A text join keeps the member id of a membership that is not removed\": a join that runs again for a live membership keeps its member id", async () => {
    await fresh();
    const clock = new SimClock(START);
    const a = service(clock);
    const p = newPhone();
    expect(await text(a.s, clock, p, "Lee 25", { app: "friendship" })).toBe("joined");
    const first = (await membershipId("friendship", p))!;
    expect(first).toBeTruthy();
    await a.s.close();
    await sql`delete from network.members where app_id = 'friendship' and id = ${first}`;
    const b = service(clock);
    expect(await text(b.s, clock, p, "Lee 25", { app: "friendship" })).toBe("joined");
    expect(await membershipId("friendship", p)).toBe(first);
    expect(await sql`select id from network.members where app_id = 'friendship' and id = ${first}`).toHaveLength(1);
  }, T);

  test("SHA66 spec/lineRouting.md, \"Every app leave gets one honest reply\": a leave from someone who is not in that app gets one reply that says so, records an opt-out of that app only", async () => {
    await fresh();
    const clock = new SimClock(START);
    const { s, directs } = service(clock);
    const stranger = newPhone();
    expect(await text(s, clock, stranger, "leave slop.date")).toBe("handled");
    const toStranger = directs.filter(d => d.to === stranger);
    expect(toStranger).toHaveLength(1);
    expect(toStranger[0]!.body).toBe(copyFor(brandOf(APPS.love)).notInApp);
    expect(await sql`select app_id, state, source from platform.consent_events where e164 = ${stranger}`).toEqual([{ app_id: "love", state: "opted_out", source: "leave" }]);
    const member = newPhone();
    expect(await text(s, clock, member, "Lee 25", { app: "friendship" })).toBe("joined");
    const before = directs.length;
    expect(await text(s, clock, member, "leave love")).toBe("handled");
    expect(directs.slice(before).map(d => d.body)).toEqual([copyFor(brandOf(APPS.love)).notInApp]);
    expect(copyFor(brandOf(APPS.love)).notInApp).not.toMatch(/friendship/i);
    expect(await membershipId("friendship", member)).toBeTruthy();
    expect((await sql`select state from platform.consent_events where e164 = ${member} and app_id = 'love' order by at desc, id desc limit 1`)[0]?.state).toBe("opted_out");
    expect((await sql`select state from platform.consent_events where e164 = ${member} and app_id = 'friendship' order by at desc, id desc limit 1`)[0]?.state).toBe("opted_in");
    await sql`insert into platform.memberships (app_id, person_id, member_id, state)
      select 'career', ph.person_id, ${`career_invited_${phoneSeq}`}, 'invited' from platform.phone_identities ph where ph.e164 = ${member}`;
    const beforeInvited = directs.length;
    expect(await text(s, clock, member, "leave career")).toBe("handled");
    expect(directs.slice(beforeInvited).map(d => d.body)).toEqual([copyFor(brandOf(APPS.career)).notInApp]);
    expect((await sql`select state from platform.consent_events where e164 = ${member} and app_id = 'career' order by at desc, id desc limit 1`)[0]?.state).toBe("opted_out");
    expect(await text(s, clock, member, "leave friends.help")).toBe("left");
  }, T);
});
