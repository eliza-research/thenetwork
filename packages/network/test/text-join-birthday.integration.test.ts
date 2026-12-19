import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { MINUTE, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { signBlooioPayload } from "../../blooio/src/blooio/webhook.ts";
import { dropTestDb, pgAvailable, testDb } from "../../db/test/pg.ts";
import { APPS, type AppId } from "../../platform/src/apps.ts";
import { PgPeopleStore } from "../../platform/src/pg-store.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { LOOKING_FOR_ASK_MINOR, NetworkService, WEBHOOK_PATH } from "../service/service.ts";
import { brandOf, copyFor } from "../src/copy.ts";

const T = 300_000;
const START = Date.UTC(2026, 10, 22, 17);
const SECRET = "whsec_shared";

let url: string;
let sql: SQL;
let phoneSeq = 0;
const newPhone = () => `+1917555${String(1000 + ++phoneSeq).padStart(4, "0")}`;
let evt = 0;
const open: NetworkService[] = [];
const friendshipCopy = copyFor(brandOf(APPS.friendship));
const loveCopy = copyFor(brandOf(APPS.love));
const ntwrkCopy = copyFor(brandOf(APPS.ntwrk));
const careerCopy = copyFor(brandOf(APPS.career));

function service(clock: SimClock) {
  const directs: { app: string; to: string; body: string }[] = [];
  const s = new NetworkService({
    url, clock, instance: "birthday", log: () => {}, env: { PLATFORM_ENV: "dev" },
    networks: [{ id: "ntwrk:nyc", matchingEnabled: false }, { id: "love:nyc", matchingEnabled: false }, { id: "friendship:nyc", matchingEnabled: false }, { id: "career:nyc", matchingEnabled: false }],
    tokens: "admin:adm-tok,safety:safe-tok", webhookSecret: SECRET, network: { seed: 1 },
    adapter: (_net, rt) => {
      const a = new DryRunAdapter(() => {});
      a.direct = async (to, body) => { directs.push({ app: rt.app.id, to, body }); return "dry_run"; };
      return a;
    },
  });
  open.push(s);
  return { s, directs };
}

async function text(s: NetworkService, clock: SimClock, from: string, body: string): Promise<string> {
  const n = ++evt;
  const raw = JSON.stringify({ id: `evt_${n}`, type: "message.received", api_version: "2026-10-01", created_at: clock.now(), organization_id: "org_test",
    data: { message_id: `msg_${n}`, sender: from, chat_id: from, text: body, protocol: "imessage" } });
  const res = await s.fetch(new Request(`http://127.0.0.1${WEBHOOK_PATH}`, {
    method: "POST", headers: { "content-type": "application/json", "x-blooio-signature": signBlooioPayload(SECRET, raw, Math.floor(clock.now() / 1000)) }, body: raw,
  }));
  expect(res.status).toBe(200);
  clock.advance(MINUTE);
  return (await res.json()).result as string;
}

const personOf = async (e164: string) => (await sql`select person_id::text as id from platform.phone_identities where e164 = ${e164}`)[0]?.id as string | undefined;
const birthDateOf = async (e164: string) => (await sql`select p.birth_date from platform.people p join platform.phone_identities ph on ph.person_id = p.id where ph.e164 = ${e164}`)[0]?.birth_date ?? null;
const memberIdOf = async (app: AppId, e164: string) => (await sql`select m.id from network.members m join platform.phone_identities ph on ph.person_id = m.person_id
  where m.app_id = ${app} and ph.e164 = ${e164}`)[0]!.id as string;
const outbound = async (member: string) => (await sql`select body from network.messages where member_id = ${member} and direction = 'outbound' order by ts, id`).map(r => (r as { body: string }).body);
const signalsOf = async (person: string) => (await sql`select person_id from platform.person_minor_signals where person_id = ${person}::uuid`).length;
const birthRowOf = async (e164: string) => (await sql`select p.birth_date, p.birth_lower, p.birth_upper from platform.people p
  join platform.phone_identities ph on ph.person_id = p.id where ph.e164 = ${e164}`)[0] as { birth_date: number | null; birth_lower: number | null; birth_upper: number | null };
async function expectExactBirth(e164: string, birthDate: number) {
  const row = await birthRowOf(e164);
  expect(row.birth_date).toBe(birthDate);
  expect(row.birth_upper).toBe(birthDate);
  expect(row.birth_lower!).toBeLessThan(row.birth_upper!);
}
const minorSignalOf = (s: NetworkService, id: string) => s.runtimeFor("friendship")!.readState(n => n.memberList().find(x => x.id === id)?.minorSignal);
const teenReadyOf = (s: NetworkService, id: string) =>
  s.runtimeFor("friendship")!.readState(n => (n as unknown as { rosterSideOf(memberId: string): { ready: boolean } }).rosterSideOf(id).ready);
const olderCasesOf = (s: NetworkService, id: string) =>
  s.runtimeFor("friendship")!.readState(n => n.safetyCases().filter(c => c.memberId === id).flatMap(c => c.events).filter(e => e.kind === "older_than_stated").length);

async function staffMember(s: NetworkService, clock: SimClock, app: AppId, e164: string, firstName: string, age: number): Promise<string> {
  const people = new PgPeopleStore(sql);
  const person = await people.createPerson({ id: randomUUID(), e164, method: "staff", at: clock.now(), lowestAge: null });
  const m = { app, personId: person.id, memberId: `${app}_${randomUUID()}`, state: "active" as const, review: null, firstName, profile: {}, joinedAt: clock.now(), leftAt: null };
  await people.putMembership(m);
  await people.addConsent({ e164, app, state: "opted_in", source: "staff", at: clock.now() });
  expect(await s.createMember(s.runtimeFor(app)!, m, { age, recordedAge: age, firstName })).toBe(true);
  return m.memberId;
}

async function agelessMember(s: NetworkService, clock: SimClock, app: AppId, e164: string, firstName: string): Promise<string> {
  const id = await staffMember(s, clock, app, e164, firstName, 30);
  await sql`update network.members set age = null where id = ${id}`;
  expect(await sql`select age from platform.matching_ages where app_id = ${app} and member_id = ${id}`).toEqual([{ age: null }]);
  return id;
}

const storedScopeTold = async (network: string, memberId: string) => (await sql`select m->>'minorScopeToldAt' as told from network.network_state s,
  jsonb_array_elements(s.state->'members') m where s.id = ${network} and m->>'id' = ${memberId}`)[0]?.told ?? null;

describe.skipIf(!pgAvailable)("text join by birthday (Postgres)", () => {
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

  test("the join question asks for the birthday, and a name with a birthday joins with an exact birth date", async () => {
    const clock = new SimClock(START);
    const { s, directs } = service(clock);
    await s.start();
    const sam = newPhone();
    expect(await text(s, clock, sam, "friends.help")).toBe("join_asked");
    expect(directs.at(-1)!.body).toBe(friendshipCopy.joinAsk(APPS.friendship.minJoinAge));
    expect(directs.at(-1)!.body).toContain("your birthday (month, day and year)");
    expect(await text(s, clock, sam, "Sam, March 15 2010")).toBe("joined");
    await expectExactBirth(sam, 20100315);
    expect(await outbound(await memberIdOf("friendship", sam))).toContain(friendshipCopy.welcomeMinor("Sam", "MinorAgeCheckNotice"));
  }, T);

  test("a teen who joins slop.date by text hears in the welcome that slop.date makes no dates under 18", async () => {
    const clock = new SimClock(START);
    const { s } = service(clock);
    await s.start();
    const kim = newPhone();
    expect(await text(s, clock, kim, "slop.date")).toBe("join_asked");
    expect(await text(s, clock, kim, "Kim, 3/15/2010")).toBe("joined");
    const sent = await outbound(await memberIdOf("love", kim));
    expect(sent).toContain(loveCopy.welcomeMinor("Kim", "MinorLoveNotice"));
    expect(sent.some(b => b.includes(loveCopy.minorLove))).toBe(true);
    expect(sent).not.toContain(loveCopy.welcomeMinor("Kim", "MinorSinglePlayerNotice"));
  }, T);

  test("a birthday sent as the answer to the age question is stored as an exact birth date", async () => {
    const clock = new SimClock(START);
    const { s } = service(clock);
    await s.start();
    const dee = newPhone();
    const id = await agelessMember(s, clock, "friendship", dee, "Dee");
    await text(s, clock, dee, "hi");
    expect((await outbound(id)).at(-1)).toBe(friendshipCopy.welcomeAskAge("Dee"));
    await s.runtimeFor("friendship")!.deliver();
    await text(s, clock, dee, "3/15/2010");
    await expectExactBirth(dee, 20100315);
  }, T);

  test("a numeric birthday whose month is not clear is not stored: the line asks which date it is, and the month as a word is stored", async () => {
    const clock = new SimClock(START);
    const { s, directs } = service(clock);
    await s.start();
    const eve = newPhone();
    const id = await agelessMember(s, clock, "friendship", eve, "Eve");
    await text(s, clock, eve, "hi");
    await s.runtimeFor("friendship")!.deliver();
    await text(s, clock, eve, "01/12/2009");
    expect((await outbound(id)).at(-1)).toBe(friendshipCopy.birthdayWhich("January 12, 2009", "December 1, 2009"));
    expect((await birthRowOf(eve)).birth_date).toBeNull();
    await s.runtimeFor("friendship")!.deliver();
    await text(s, clock, eve, "December 1, 2009");
    await expectExactBirth(eve, 20091201);
    const ida = newPhone();
    expect(await text(s, clock, ida, "friends.help")).toBe("join_asked");
    expect(await text(s, clock, ida, "Ida, 01/12/2009")).toBe("join_asked");
    expect(directs.at(-1)!.body).toBe(friendshipCopy.birthdayWhich("January 12, 2009", "December 1, 2009"));
    expect(await personOf(ida)).toBeUndefined();
    expect(await text(s, clock, ida, "December 1, 2009")).toBe("joined");
    await expectExactBirth(ida, 20091201);
  }, T);

  test("the month as a word alone answers the birthday question and is stored", async () => {
    const clock = new SimClock(START);
    const { s, directs } = service(clock);
    await s.start();
    const uma = newPhone();
    const id = await agelessMember(s, clock, "friendship", uma, "Uma");
    await text(s, clock, uma, "hi");
    await s.runtimeFor("friendship")!.deliver();
    await text(s, clock, uma, "01/12/2009");
    expect((await outbound(id)).at(-1)).toBe(friendshipCopy.birthdayWhich("January 12, 2009", "December 1, 2009"));
    expect((await birthRowOf(uma)).birth_date).toBeNull();
    await s.runtimeFor("friendship")!.deliver();
    await text(s, clock, uma, "December");
    await expectExactBirth(uma, 20091201);

    const bea = newPhone();
    expect(await text(s, clock, bea, "friends.help")).toBe("join_asked");
    expect(await text(s, clock, bea, "Bea, 01/12/2009")).toBe("join_asked");
    expect(directs.at(-1)!.body).toBe(friendshipCopy.birthdayWhich("January 12, 2009", "December 1, 2009"));
    expect(await personOf(bea)).toBeUndefined();
    expect(await text(s, clock, bea, "December")).toBe("joined");
    await expectExactBirth(bea, 20091201);
    const beaPersonId = (await personOf(bea))!;
    expect((await s.people.getMembership(beaPersonId, "friendship"))?.firstName).toBe("Bea");

    const zed = newPhone();
    expect(await text(s, clock, zed, "friends.help")).toBe("join_asked");
    expect(await text(s, clock, zed, "Zed, 01/12/2009")).toBe("join_asked");
    expect(await text(s, clock, zed, "29")).toBe("joined");
    expect((await birthRowOf(zed)).birth_date).toBeNull();
  }, T);

  test("a shared line keeps an unclear birthday with the pending app and accepts the selected month and day", async () => {
    const clock = new SimClock(START);
    const { s, directs } = service(clock);
    await s.start();
    const sam = newPhone();
    const other = await agelessMember(s, clock, "love", sam, "Sam");
    expect(await text(s, clock, sam, "friends.help")).toBe("join_asked");
    expect(await text(s, clock, sam, "Sam, 05/12/92")).toBe("join_asked");
    expect(directs.at(-1)).toEqual({ app: "friendship", to: sam, body: friendshipCopy.birthdayWhich("May 12, 1992", "December 5, 1992") });
    expect(await birthDateOf(sam)).toBeNull();
    expect(await text(s, clock, sam, "December 6")).toBe("join_asked");
    expect(directs.at(-1)).toEqual({ app: "friendship", to: sam, body: friendshipCopy.birthdayWhich("May 12, 1992", "December 5, 1992") });
    expect(await birthDateOf(sam)).toBeNull();
    expect(await text(s, clock, sam, "December 5")).toBe("joined");
    await expectExactBirth(sam, 19921205);
    expect((await s.people.getMembership((await personOf(sam))!, "friendship"))?.firstName).toBe("Sam");
    expect(await sql`select id from network.messages where member_id = ${other} and direction = 'inbound'`).toEqual([]);
  }, T);

  test("a past date in a join answer that a typed age or another number contradicts is no birthday: nothing is declined or stored, and the line asks again", async () => {
    const clock = new SimClock(START);
    const { s, directs } = service(clock);
    await s.start();
    const sam = newPhone(), ari = newPhone();
    expect(await text(s, clock, sam, "friends.help")).toBe("join_asked");
    expect(await text(s, clock, sam, "Sam, moved here 3/15/2024, 29")).toBe("join_asked");
    expect(directs.at(-1)!.body).toBe(friendshipCopy.joinAsk(APPS.friendship.minJoinAge));
    expect(await personOf(sam)).toBeUndefined();
    expect(await text(s, clock, sam, "29")).toBe("joined");
    expect((await birthRowOf(sam)).birth_date).toBeNull();
    expect(await text(s, clock, ari, "friends.help")).toBe("join_asked");
    expect(await text(s, clock, ari, "Ari 29 3/15/2024")).toBe("join_asked");
    expect(await personOf(ari)).toBeUndefined();
    expect(await text(s, clock, ari, "Ari 29")).toBe("joined");
    expect((await birthRowOf(ari)).birth_date).toBeNull();
  }, T);

  test("a birthday stated on an open turn is stored as an exact birth date", async () => {
    const clock = new SimClock(START);
    const { s } = service(clock);
    await s.start();
    const kit = newPhone();
    expect(await text(s, clock, kit, "friends.help")).toBe("join_asked");
    expect(await text(s, clock, kit, "Kit 16")).toBe("joined");
    expect((await birthRowOf(kit)).birth_date).toBeNull();
    await text(s, clock, kit, "my birthday is March 15, 2010 and I like chess");
    await expectExactBirth(kit, 20100315);
  }, T);

  test("a teen who joins with a birthday needs a staff age pass and stays ready after stating their true age", async () => {
    const clock = new SimClock(START);
    const { s } = service(clock);
    await s.start();
    const kim = newPhone();
    expect(await text(s, clock, kim, "friends.help")).toBe("join_asked");
    expect(await text(s, clock, kim, "Kim, 3/15/2011")).toBe("joined");
    const friendship = s.runtimeFor("friendship")!;
    await friendship.tick();
    const id = await memberIdOf("friendship", kim);
    expect(await outbound(id)).toContain(friendshipCopy.welcomeMinor("Kim", "MinorAgeCheckNotice"));
    expect(await minorSignalOf(s, id)).toBe(false);
    expect(await signalsOf((await personOf(kim))!)).toBe(0);
    expect(await teenReadyOf(s, id)).toBe(false);
    const staff = { id: "fixture-safety", roles: ["safety" as const], grants: [{ role: "safety" as const, app: "friendship" as const }], via: "sso" as const };
    expect(await s.verify(staff, friendship, id, "age", "pass", "confirmed by safety")).toEqual({ ok: true });
    expect(await teenReadyOf(s, id)).toBe(true);
    await text(s, clock, kim, "I'm 15");
    await text(s, clock, kim, "I'm in 10th grade btw");
    await friendship.tick();
    expect(await minorSignalOf(s, id)).toBe(false);
    expect(await sql`update network.facets set valid_to=${new Date(clock.now())} where id=${id + ":verify:age"} and app_id='friendship' returning member_id`).toEqual([{ member_id: id }]);
    const readiness = async () => ({
      roster: await teenReadyOf(s, id),
      relay: (await friendship.relayParties([id])).get(id)?.teenReady,
    });
    expect(await readiness()).toEqual({ roster: true, relay: true });
    clock.advance(1);
    expect(await readiness()).toEqual({ roster: false, relay: false });
    expect(await signalsOf((await personOf(kim))!)).toBe(0);
  }, T);

  test("a minor's looking-for question offers friendship only: \"friendship and work\" enrolls friends.help alone and \"love\" enrolls nothing", async () => {
    const clock = new SimClock(START);
    const { s } = service(clock);
    await s.start();
    const pia = newPhone(), rae = newPhone();
    expect(await text(s, clock, pia, "hey there")).toBe("join_asked");
    expect(await text(s, clock, pia, "Pia, 3/15/2011")).toBe("joined");
    const sent = await outbound(await memberIdOf("ntwrk", pia));
    expect(sent).toContain(ntwrkCopy.welcomeMinor("Pia", "MinorAgeCheckNotice"));
    expect(sent).toContain(LOOKING_FOR_ASK_MINOR);
    expect(LOOKING_FOR_ASK_MINOR).not.toMatch(/\b(work|dating|both)\b/i);
    expect(LOOKING_FOR_ASK_MINOR).toContain("Reply FRIENDSHIP to start.");
    expect(await text(s, clock, pia, "friends and work")).toBe("handled");
    const apps = async (e164: string) => (await sql`select m.app_id, m.state from platform.memberships m join platform.phone_identities ph on ph.person_id = m.person_id
      where ph.e164 = ${e164} order by m.app_id`).map(r => { const row = r as { app_id: string; state: string }; return `${row.app_id}:${row.state}`; });
    expect(await apps(pia)).toEqual(["friendship:active", "ntwrk:active"]);
    expect(await text(s, clock, rae, "hey there")).toBe("join_asked");
    expect(await text(s, clock, rae, "Rae, 3/15/2011")).toBe("joined");
    expect(await text(s, clock, rae, "love")).toBe("handled");
    expect(await apps(rae)).toEqual(["ntwrk:active"]);
  }, T);

  test("a minor who is already a slop.date member hears once that slop.date makes no dates for them", async () => {
    const clock = new SimClock(START);
    const first = service(clock);
    await first.s.start();
    const bo = newPhone();
    expect(await text(first.s, clock, bo, "slop.date")).toBe("join_asked");
    expect(await text(first.s, clock, bo, "Bo, 3/15/2010")).toBe("joined");
    const id = await memberIdOf("love", bo);
    expect(await storedScopeTold("love:nyc", id)).not.toBeNull();
    expect((await outbound(id)).filter(b => b === loveCopy.minorLove)).toHaveLength(0);
    await first.s.close();
    await sql`update network.network_state set state = jsonb_set(state, '{members}',
      (select jsonb_agg(m - 'minorScopeToldAt') from jsonb_array_elements(state->'members') m)) where id = 'love:nyc'`;
    expect(await storedScopeTold("love:nyc", id)).toBeNull();
    const second = service(clock);
    await second.s.start();
    expect(await text(second.s, clock, bo, "hey, what's up")).toBe("handled");
    expect((await outbound(id)).filter(b => b === loveCopy.minorLove)).toHaveLength(1);
    expect(await storedScopeTold("love:nyc", id)).not.toBeNull();
    await text(second.s, clock, bo, "any ideas for saturday?");
    expect((await outbound(id)).filter(b => b === loveCopy.minorLove)).toHaveLength(1);
  }, T);

  test("a minor member of peon.biz hears in the welcome that peon.biz finds no work for them, and is not told again", async () => {
    const clock = new SimClock(START);
    const { s } = service(clock);
    await s.start();
    const pat = newPhone();
    const id = await staffMember(s, clock, "career", pat, "Pat", 16);
    await text(s, clock, pat, "hi");
    expect(await outbound(id)).toContain(careerCopy.welcomeMinor("Pat", "MinorCareerNotice"));
    expect(await storedScopeTold("career:nyc", id)).not.toBeNull();
    await text(s, clock, pat, "can you help me find a summer job?");
    expect((await outbound(id)).filter(b => b === careerCopy.minorCareer)).toHaveLength(0);
  }, T);

  test("an ageless slop.date member who answers the age question with a teen birthday hears the love sentence once", async () => {
    const clock = new SimClock(START);
    const { s } = service(clock);
    await s.start();
    const lu = newPhone();
    const id = await agelessMember(s, clock, "love", lu, "Lu");
    await text(s, clock, lu, "hi");
    expect((await outbound(id)).at(-1)).toBe(loveCopy.welcomeAskAge("Lu"));
    await s.runtimeFor("love")!.deliver();
    await text(s, clock, lu, "3/15/2010");
    await expectExactBirth(lu, 20100315);
    expect((await outbound(id)).filter(b => b === loveCopy.minorLove)).toHaveLength(1);
    expect(await storedScopeTold("love:nyc", id)).not.toBeNull();
    await s.runtimeFor("love")!.deliver();
    await text(s, clock, lu, "ok");
    expect((await outbound(id)).filter(b => b === loveCopy.minorLove)).toHaveLength(1);
  }, T);

  test("a minor who is already a peon.biz member hears once with their next message that peon.biz finds no work for them", async () => {
    const clock = new SimClock(START);
    const first = service(clock);
    await first.s.start();
    const ray = newPhone();
    const id = await staffMember(first.s, clock, "career", ray, "Ray", 16);
    await text(first.s, clock, ray, "hi");
    expect(await outbound(id)).toContain(careerCopy.welcomeMinor("Ray", "MinorCareerNotice"));
    expect((await outbound(id)).filter(b => b === careerCopy.minorCareer)).toHaveLength(0);
    await first.s.close();
    await sql`update network.network_state set state = jsonb_set(state, '{members}',
      (select jsonb_agg(m - 'minorScopeToldAt') from jsonb_array_elements(state->'members') m)) where id = 'career:nyc'`;
    expect(await storedScopeTold("career:nyc", id)).toBeNull();
    const second = service(clock);
    await second.s.start();
    await text(second.s, clock, ray, "can you look at my resume?");
    expect((await outbound(id)).filter(b => b === careerCopy.minorCareer)).toHaveLength(1);
    expect(await storedScopeTold("career:nyc", id)).not.toBeNull();
    await text(second.s, clock, ray, "thanks, anything else?");
    expect((await outbound(id)).filter(b => b === careerCopy.minorCareer)).toHaveLength(1);
  }, T);

  test("a friends.help member with a stored minor signal who gives an exact teen birthday hears the single-player notice, never the birthday ask or the teen notice", async () => {
    const clock = new SimClock(START);
    const { s } = service(clock);
    await s.start();
    const lee = newPhone();
    const id = await agelessMember(s, clock, "friendship", lee, "Lee");
    const person = (await personOf(lee))!;
    await sql`insert into platform.person_minor_signals (person_id, at) values (${person}::uuid, ${new Date(clock.now())}::timestamptz)`;
    expect(await signalsOf(person)).toBe(1);
    await text(s, clock, lee, "hi");
    await s.runtimeFor("friendship")!.deliver();
    await text(s, clock, lee, "3/15/2011");
    await expectExactBirth(lee, 20110315);
    await text(s, clock, lee, "what can you do for me?");
    const sent = await outbound(id);
    expect(sent).toContain(friendshipCopy.minorNotice);
    expect(sent.some(b => b.includes(friendshipCopy.minorBirthdayAsk))).toBe(false);
    expect(sent.some(b => b.includes(friendshipCopy.minorTeenFriendship))).toBe(false);
    expect(sent).not.toContain(friendshipCopy.welcomeMinor("Lee", "MinorTeenFriendNotice"));
    expect(await teenReadyOf(s, id)).toBe(false);
  }, T);

  test("a member whose age is in doubt hears the single-player notice and never the birthday ask", async () => {
    const clock = new SimClock(START);
    const { s } = service(clock);
    await s.start();
    const jo = newPhone();
    expect(await text(s, clock, jo, "friends.help")).toBe("join_asked");
    expect(await text(s, clock, jo, "Jo, 25")).toBe("joined");
    const id = await memberIdOf("friendship", jo);
    await text(s, clock, jo, "I'm 16");
    expect(await minorSignalOf(s, id)).toBe(true);
    const sent = await outbound(id);
    expect(sent).toContain(friendshipCopy.minorNotice);
    expect(sent.some(b => b.includes(friendshipCopy.minorBirthdayAsk))).toBe(false);
    expect(sent.some(b => b.includes(friendshipCopy.minorTeenFriendship))).toBe(false);
  }, T);

  test("an older age in the same message as a teen birthday, or two years above the birth date, is reported older than stated once", async () => {
    const clock = new SimClock(START);
    const { s } = service(clock);
    await s.start();
    const lu = newPhone(), mo = newPhone();
    expect(await text(s, clock, lu, "friends.help")).toBe("join_asked");
    expect(await text(s, clock, lu, "Lu 16")).toBe("joined");
    const friendship = s.runtimeFor("friendship")!;
    await friendship.tick();
    const luId = await memberIdOf("friendship", lu);
    await text(s, clock, lu, "my birthday is 3/15/2010, I'm 24");
    expect(await friendship.readState(n => n.memberList().find(x => x.id === luId)?.olderReported === true)).toBe(true);
    await text(s, clock, lu, "I'm 24");
    expect(await olderCasesOf(s, luId)).toBe(1);
    expect(await text(s, clock, mo, "friends.help")).toBe("join_asked");
    expect(await text(s, clock, mo, "Mo, 2010-03-15")).toBe("joined");
    await friendship.tick();
    const moId = await memberIdOf("friendship", mo);
    await text(s, clock, mo, "I'm 17");
    expect(await friendship.readState(n => n.memberList().find(x => x.id === moId)?.olderReported === true)).toBe(false);
    await text(s, clock, mo, "I'm 18");
    expect(await friendship.readState(n => n.memberList().find(x => x.id === moId)?.olderReported === true)).toBe(true);
  }, T);

  test("a pending age cannot resolve a conflicting birthday and age in a later join answer", async () => {
    const clock = new SimClock(START);
    const { s, directs } = service(clock);
    await s.start();
    const sam = newPhone();
    expect(await text(s, clock, sam, "friends.help")).toBe("join_asked");
    expect(await text(s, clock, sam, "24")).toBe("join_asked");
    expect(directs.at(-1)!.body).toBe(friendshipCopy.joinNeedName);
    expect(await text(s, clock, sam, "Sam, 24, 2010-03-15")).toBe("join_asked");
    expect(directs.at(-1)!.body).toBe(friendshipCopy.joinAsk(APPS.friendship.minJoinAge));
    expect(await personOf(sam)).toBeUndefined();
    expect(await text(s, clock, sam, "2010-03-15")).toBe("joined");
    const row = await birthRowOf(sam);
    expect(row.birth_date).toBe(20100315);
    expect(row.birth_lower!).toBeGreaterThanOrEqual(row.birth_upper!);
    expect(await teenReadyOf(s, await memberIdOf("friendship", sam))).toBe(false);
  }, T);

  test("a birthday one day short of 13 still declines when the sender rounds up", async () => {
    const clock = new SimClock(START);
    const { s, directs } = service(clock);
    await s.start();
    const lee = newPhone();
    expect(await text(s, clock, lee, "friends.help")).toBe("join_asked");
    expect(await text(s, clock, lee, "Lee, 13, born 2013-11-23")).toBe("under_age");
    expect(directs.at(-1)!.body).toBe(APPS.friendship.brand.underAge);
    expect(await personOf(lee)).toBeUndefined();
  }, T);

  test("a previous age does not choose a month for a later birthday", async () => {
    const clock = new SimClock(START);
    const { s, directs } = service(clock);
    await s.start();
    const sam = newPhone();
    expect(await text(s, clock, sam, "friends.help")).toBe("join_asked");
    expect(await text(s, clock, sam, "33")).toBe("join_asked");
    expect(directs.at(-1)!.body).toBe(friendshipCopy.joinNeedName);
    expect(await text(s, clock, sam, "Sam, 05/12/92")).toBe("join_asked");
    expect(directs.at(-1)!.body).toBe(friendshipCopy.birthdayWhich("May 12, 1992", "December 5, 1992"));
    expect(await text(s, clock, sam, "December 5")).toBe("joined");
    await expectExactBirth(sam, 19921205);
  }, T);

  test("a birthday without a name waits in the pending join with its birth date, and the name completes the join", async () => {
    const clock = new SimClock(START);
    const { s, directs } = service(clock);
    await s.start();
    const kit = newPhone();
    expect(await text(s, clock, kit, "friends.help")).toBe("join_asked");
    expect(await text(s, clock, kit, "3/15/2010")).toBe("join_asked");
    expect(directs.at(-1)!.body).toBe(friendshipCopy.joinNeedName);
    expect((await sql`select birth_date from platform.pending_texts where kind = 'join' and birth_date is not null`).map(r => (r as { birth_date: number }).birth_date)).toContain(20100315);
    expect(await text(s, clock, kit, "Kit")).toBe("joined");
    expect(await birthDateOf(kit)).toBe(20100315);
  }, T);

  test("a birthday under 13 is the kind decline with no person and no birth date; a two-digit year is no answer; \"Sam 12\" is the decline", async () => {
    const clock = new SimClock(START);
    const { s, directs } = service(clock);
    await s.start();
    const lee = newPhone(), max = newPhone(), sam = newPhone();
    expect(await text(s, clock, lee, "friends.help")).toBe("join_asked");
    expect(await text(s, clock, lee, "Lee, born 2013-11-23")).toBe("under_age");
    expect(directs.at(-1)!.body).toBe(APPS.friendship.brand.underAge);
    expect(await personOf(lee)).toBeUndefined();
    expect(await text(s, clock, max, "friends.help")).toBe("join_asked");
    expect(await text(s, clock, max, "Max, 3/15/10")).toBe("join_asked");
    expect(directs.at(-1)!.body).toBe(friendshipCopy.joinAsk(APPS.friendship.minJoinAge));
    expect(await personOf(max)).toBeUndefined();
    expect(await text(s, clock, sam, "friends.help")).toBe("join_asked");
    expect(await text(s, clock, sam, "Sam 12")).toBe("under_age");
    expect(await personOf(sam)).toBeUndefined();
    const may = newPhone();
    expect(await text(s, clock, may, "friends.help")).toBe("join_asked");
    expect(await text(s, clock, may, "May 6")).toBe("under_age");
    expect(await personOf(may)).toBeUndefined();
  }, T);

  test("on slop.date an adult record that says \"I'm 15\" opens a person signal and hears the love sentence", async () => {
    const clock = new SimClock(START);
    const { s } = service(clock);
    await s.start();
    const jo = newPhone();
    expect(await text(s, clock, jo, "slop.date")).toBe("join_asked");
    expect(await text(s, clock, jo, "Jo, 25")).toBe("joined");
    const person = (await personOf(jo))!;
    expect(await signalsOf(person)).toBe(0);
    await text(s, clock, jo, "I'm 15");
    expect(await outbound(await memberIdOf("love", jo))).toContain(loveCopy.minorLove);
    expect(await outbound(await memberIdOf("love", jo))).not.toContain(loveCopy.minorNotice);
    expect(await signalsOf(person)).toBe(1);
  }, T);

  test("a teen whose join answer states the age that the birthday gives opens no person signal", async () => {
    const clock = new SimClock(START);
    const { s } = service(clock);
    await s.start();
    const kim = newPhone();
    expect(await text(s, clock, kim, "friends.help")).toBe("join_asked");
    expect(await text(s, clock, kim, "Kim, 3/15/2010, I'm 16")).toBe("joined");
    expect(await birthDateOf(kim)).toBe(20100315);
    expect(await signalsOf((await personOf(kim))!)).toBe(0);
  }, T);

  test("a member with a teen birth date who says \"lol I'm 24 actually\" on an open turn is reported older than stated", async () => {
    const clock = new SimClock(START);
    const { s } = service(clock);
    await s.start();
    const ana = newPhone();
    expect(await text(s, clock, ana, "friends.help")).toBe("join_asked");
    expect(await text(s, clock, ana, "Ana, 2010-03-15")).toBe("joined");
    const friendship = s.runtimeFor("friendship")!;
    await friendship.tick();
    const id = await memberIdOf("friendship", ana);
    expect(await friendship.readState(n => n.memberList().find(x => x.id === id)?.olderReported === true)).toBe(false);
    await text(s, clock, ana, "lol I'm 24 actually");
    expect(await friendship.readState(n => n.memberList().find(x => x.id === id)?.olderReported === true)).toBe(true);
  }, T);
});
