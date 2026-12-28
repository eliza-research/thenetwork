// spec/lineRouting.md, "Story: Keep carrier commands, bans and age ahead of every other reading"
// spec/lineRouting.md, "Story: Join the apps I asked for from The Network"
// spec/lineRouting.md, "Story: Report a person in the app where I met them"
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { DAY, MINUTE, SimClock } from "@thenetwork/core";
import { earliestDayKeyOf } from "../../core/src/birth-date.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { signBlooioPayload } from "../../blooio/src/blooio/webhook.ts";
import { dropDb, pgAvailable } from "../../db/test/pg.ts";
import { cloneTestDb, devPgUp } from "../../db/dev-pg.ts";
import { APPS, keywordApp, lookingFor, lookingForReading, type AppId } from "../../platform/src/apps.ts";
import { detectKeyword } from "../../platform/src/consent.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService, parseJoinText, WEBHOOK_PATH } from "../service/service.ts";
import { START } from "./mini.ts";

type Row =
  | { kind: "first"; text: string; reading: { command: string; app: AppId | null }; decision: { outcome: string; app: AppId } }
  | { kind: "join"; text: string; reading: { age: number | null; name?: string }; decision: { outcome: string } }
  | { kind: "lookingFor"; text: string; explicitChoice?: true; reading: Record<string, unknown>; decision: { apps: AppId[] } };

const REPO = resolve(import.meta.dirname, "../../..");
const ROWS: Row[] = readFileSync(`${REPO}/packages/sim/evals/network/line-routing.jsonl`, "utf8").trim().split("\n").map(l => JSON.parse(l) as Row);
const COMMAND = { stop: "LineStop", stop_all: "LineStop", help: "LineHelp", start: "LineStart" } as const;
const APP_WORDS = Object.values(APPS).flatMap(a => [a.id, ...a.domain.split(".")]);
const ENROLL_ORDER = ["friendship", "love", "career"];

const T = 600_000;
const SECRET = "whsec_shared";
const DB = `platform_test_${process.pid}_line_routing`;

let url: string;
let sql: SQL;
let phoneSeq = 0;
const newPhone = () => `+1646555${String(1000 + ++phoneSeq).padStart(4, "0")}`;
let evt = 0;
const open: NetworkService[] = [];

function service(clock: SimClock) {
  const directs: { app: string; to: string; body: string }[] = [];
  const s = new NetworkService({
    url, clock, instance: "routing", log: () => {}, env: { PLATFORM_ENV: "dev" },
    networks: [{ id: "ntwrk:nyc", matchingEnabled: false }, { id: "love:nyc", matchingEnabled: false }, { id: "friendship:nyc", matchingEnabled: false }, { id: "career:nyc", matchingEnabled: false }],
    tokens: "admin:adm-tok", webhookSecret: SECRET, network: { seed: 1 },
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

const activeApps = async (e164: string) => (await sql<{ app_id: string }[]>`select m.app_id from platform.memberships m join platform.phone_identities ph on ph.person_id = m.person_id
  where ph.e164 = ${e164} and m.state = 'active' order by m.app_id`).map(r => r.app_id);

const memberIdOf = async (app: AppId, e164: string) => (await sql<{ id: string }[]>`select m.id from network.members m join platform.phone_identities ph on ph.person_id = m.person_id
  where m.app_id = ${app} and ph.e164 = ${e164}`)[0]!.id;

async function metInLove(s: NetworkService, clock: SimClock, withFriends = true) {
  const ana = newPhone(), ben = newPhone();
  expect(await text(s, clock, ben, "slop.date")).toBe("join_asked");
  expect(await text(s, clock, ben, "Ben, 32")).toBe("joined");
  expect(await text(s, clock, ana, "slop.date")).toBe("join_asked");
  expect(await text(s, clock, ana, "Ana, 30")).toBe("joined");
  const anaLove = await memberIdOf("love", ana), benLove = await memberIdOf("love", ben);
  await s.runtimeFor("love")!.unitOfWork(n => {
    const state = n.exportState();
    const anaMember = state.members.find(m => m.id === anaLove);
    if (anaMember) {
      anaMember.stage = "active";
      delete anaMember.awaiting;
    }
    state.interactions.push({ id: "routing-met", kind: "group", category: "social", at: clock.now() - DAY, outcome: "completed", participants: [anaLove, benLove] });
    n.importState(state);
  });
  if (withFriends) {
    expect(await text(s, clock, ana, "friends.help")).toBe("join_asked");
    expect(await text(s, clock, ana, "yes")).toBe("joined");
  }
  expect(await activeApps(ana)).toEqual(withFriends ? ["friendship", "love"] : ["love"]);
  return { ana, anaLove, benLove };
}

async function askWhoInLove(s: NetworkService, clock: SimClock, ana: string, anaLove: string, benLove: string) {
  expect(await text(s, clock, ana, "report him, he was rude")).toBe("handled");
  expect(await s.runtimeFor("love")!.readState(n => n.exportState().members.find(m => m.id === anaLove)?.pendingSafety))
    .toMatchObject({ verb: "report", targets: [benLove] });
  expect(await s.runtimeFor("love")!.readState(n => n.safetyReports())).toEqual([]);
}

const compare = (misses: unknown[], text: string, got: unknown, want: unknown) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) misses.push({ text, got, want });
};

describe.skipIf(!pgAvailable)("shared-line routing corpus through the inbound path (Postgres)", () => {
  beforeAll(async () => { await devPgUp(); }, T);
  beforeEach(async () => {
    await sql?.close();
    url = await cloneTestDb(DB, { skipUp: true });
    sql = new SQL({ url, max: 2 });
  }, T);
  afterEach(async () => { for (const s of open.splice(0)) await s.close(); });
  afterAll(async () => {
    await sql?.close();
    await dropDb(url);
  });

  test("a first message: its keyword and command reading, then the app it joins or the command it runs", async () => {
    const clock = new SimClock(START);
    const { s, directs } = service(clock);
    await s.start();
    const misses: unknown[] = [];
    for (const row of ROWS.filter((r): r is Extract<Row, { kind: "first" }> => r.kind === "first")) {
      const kw = detectKeyword(row.text);
      const reading = { command: kw ? COMMAND[kw] : "LineNoCommand", app: keywordApp(row.text) ?? null };
      const from = newPhone();
      const before = directs.length;
      const outcome = await text(s, clock, from, row.text);
      const app = directs.slice(before).find(d => d.to === from)?.app ?? "ntwrk";
      compare(misses, row.text, { reading, decision: { outcome, app } }, { reading: row.reading, decision: row.decision });
    }
    expect(misses).toEqual([]);
  }, T);

  test("a join answer: the stated age and name, then a member, an age question or an under-13 decline", async () => {
    const clock = new SimClock(START);
    const { s } = service(clock);
    await s.start();
    const misses: unknown[] = [];
    for (const row of ROWS.filter((r): r is Extract<Row, { kind: "join" }> => r.kind === "join")) {
      const said = parseJoinText(row.text, APP_WORDS, true, earliestDayKeyOf(clock.now()));
      const reading = { age: said.age ?? null, ...(row.reading.name !== undefined ? { name: said.name } : {}) };
      const from = newPhone();
      expect(await text(s, clock, from, "hi")).toBe("join_asked");
      const outcome = await text(s, clock, from, row.text);
      compare(misses, row.text, { reading, decision: { outcome } }, { reading: row.reading, decision: row.decision });
      if (row.decision.outcome === "under_age") expect(await activeApps(from)).toEqual([]);
    }
    expect(misses).toEqual([]);
  }, T);

  test("the line gate: STOP before the ban, a banned or held number gets only HELP, a member's app keyword joins that app too", async () => {
    const clock = new SimClock(START);
    const { s, directs } = service(clock);
    await s.start();
    const repliesTo = (to: string, from: number) => directs.slice(from).filter(d => d.to === to).map(d => d.body);

    const banned = newPhone();
    await s.people.ban({ id: "line-routing-ban", scope: "phone", personId: null, phoneHash: s.accounts.phoneHash(banned), reason: "fixture",
      reportId: null, bannedBy: "fixture", at: clock.now() });
    let mark = directs.length;
    expect(await text(s, clock, banned, "love")).toBe("held");
    expect(await text(s, clock, banned, "hi, I'm 30")).toBe("held");
    expect(repliesTo(banned, mark)).toEqual([]);
    expect(await text(s, clock, banned, "HELP")).toBe("held");
    expect(repliesTo(banned, mark)).toHaveLength(1);
    expect(await text(s, clock, banned, "STOP")).toBe("stopped");
    expect(await activeApps(banned)).toEqual([]);

    const held = newPhone();
    expect(await text(s, clock, held, "friendship")).toBe("join_asked");
    expect(await text(s, clock, held, "Cy, 34")).toBe("joined");
    await s.people.setPhoneHold(held, "recycled_number", clock.now());
    mark = directs.length;
    expect(await text(s, clock, held, "love")).toBe("held");
    expect(await text(s, clock, held, "what's new?")).toBe("held");
    expect(repliesTo(held, mark)).toEqual([]);
    expect(await text(s, clock, held, "HELP")).toBe("held");
    expect(repliesTo(held, mark)).toHaveLength(1);

    const member = newPhone();
    expect(await text(s, clock, member, "slop.date")).toBe("join_asked");
    expect(await text(s, clock, member, "Rae, 33")).toBe("joined");
    expect(await text(s, clock, member, "friends.help")).toBe("join_asked");
    expect(await text(s, clock, member, "yes")).toBe("joined");
    expect(await activeApps(member)).toEqual(["friendship", "love"]);
    expect(await text(s, clock, member, "leave slop.date")).toBe("left");
    expect(await activeApps(member)).toEqual(["friendship"]);
    expect(await text(s, clock, member, "STOP")).toBe("handled");
    for (const app of ["friendship", "love"] as const) expect(await s.accounts.optedIn(app, member)).toBe(false);
  }, T);

  test("a report on the shared line goes to the app where the member met the person, not to the app that wrote last", async () => {
    const clock = new SimClock(START);
    const { s } = service(clock);
    await s.start();
    const { ana, benLove } = await metInLove(s, clock);
    expect(await text(s, clock, ana, "report Ben, he was rude and kept texting me")).toBe("handled");
    expect(await s.runtimeFor("love")!.readState(n => n.safetyReports())).toEqual([expect.objectContaining({ subjectId: benLove, status: "open" })]);
    expect(await s.runtimeFor("friendship")!.readState(n => n.safetyReports())).toEqual([]);
  }, T);

  test("the answer to \"Who do you mean?\" goes to the app where the question waits, and the report is filed there", async () => {
    const clock = new SimClock(START);
    const { s } = service(clock);
    await s.start();
    const { ana, anaLove, benLove } = await metInLove(s, clock);
    await askWhoInLove(s, clock, ana, anaLove, benLove);
    expect(await text(s, clock, ana, "yes")).toBe("handled");
    expect(await s.runtimeFor("love")!.readState(n => n.safetyReports())).toEqual([expect.objectContaining({ subjectId: benLove })]);
    expect(await s.runtimeFor("friendship")!.readState(n => n.safetyReports())).toEqual([]);
  }, T);

  test("a short answer after another app's newer message goes to that app and leaves the older \"Who do you mean?\" waiting", async () => {
    const clock = new SimClock(START);
    const { s } = service(clock);
    await s.start();
    const { ana, anaLove, benLove } = await metInLove(s, clock);
    const anaFriendship = await memberIdOf("friendship", ana);
    await askWhoInLove(s, clock, ana, anaLove, benLove);
    const asked = clock.now();
    const written = async (app: AppId, memberId: string) => (await sql<{ n: number }[]>`select count(*)::int as n from network.messages
      where app_id = ${app} and member_id = ${memberId} and direction = 'outbound' and ts >= ${new Date(asked)}`)[0]!.n;
    expect(["handled", "open"]).toContain(await text(s, clock, ana, "friends.help"));
    expect(await written("friendship", anaFriendship)).toBeGreaterThan(0);
    expect(await written("love", anaLove)).toBe(0);
    expect(await s.runtimeFor("love")!.readState(n => n.exportState().members.find(m => m.id === anaLove)?.pendingSafety))
      .toMatchObject({ verb: "report", targets: [benLove] });
    expect(await s.runtimeFor("love")!.readState(n => n.safetyReports())).toEqual([]);
    await text(s, clock, ana, "climbing");
    expect(await s.runtimeFor("love")!.readState(n => n.exportState().members.find(m => m.id === anaLove)?.pendingSafety))
      .toMatchObject({ verb: "report", targets: [benLove] });
    expect(await s.runtimeFor("love")!.readState(n => n.safetyReports())).toEqual([]);
  }, T);

  test("a yes answers the newest question: the report is filed first, then the waiting app offer still needs its own yes", async () => {
    const clock = new SimClock(START);
    const { s } = service(clock);
    await s.start();
    const { ana, anaLove, benLove } = await metInLove(s, clock);
    expect(await text(s, clock, ana, "peon.biz")).toBe("join_asked");
    await askWhoInLove(s, clock, ana, anaLove, benLove);
    expect(await text(s, clock, ana, "yes")).toBe("handled");
    expect(await s.runtimeFor("love")!.readState(n => n.safetyReports())).toEqual([expect.objectContaining({ subjectId: benLove })]);
    expect(await activeApps(ana)).toEqual(["friendship", "love"]);
    expect(await text(s, clock, ana, "peon.biz")).toBe("join_asked");
    expect(await text(s, clock, ana, "yes")).toBe("joined");
    expect(await activeApps(ana)).toEqual(["career", "friendship", "love"]);
  }, T);

  test("a yes to the safety question files the report for a member of one app while an offer of a second app waits", async () => {
    const clock = new SimClock(START);
    const { s } = service(clock);
    await s.start();
    const { ana, anaLove, benLove } = await metInLove(s, clock, false);
    expect(await text(s, clock, ana, "peon.biz")).toBe("join_asked");
    await askWhoInLove(s, clock, ana, anaLove, benLove);
    expect(await text(s, clock, ana, "yes")).toBe("handled");
    expect(await s.runtimeFor("love")!.readState(n => n.safetyReports())).toEqual([expect.objectContaining({ subjectId: benLove })]);
    expect(await activeApps(ana)).toEqual(["love"]);
  }, T);

  test("a yes to a newer offer of a third app joins that app and leaves the waiting \"Who do you mean?\" alone", async () => {
    const clock = new SimClock(START);
    const { s } = service(clock);
    await s.start();
    const { ana, anaLove, benLove } = await metInLove(s, clock);
    await askWhoInLove(s, clock, ana, anaLove, benLove);
    expect(await text(s, clock, ana, "peon.biz")).toBe("join_asked");
    expect(await text(s, clock, ana, "Ana, 30, 2010-03-15")).toBe("join_asked");
    expect(await activeApps(ana)).toEqual(["friendship", "love"]);
    expect(await text(s, clock, ana, "yes")).toBe("joined");
    expect(await activeApps(ana)).toEqual(["career", "friendship", "love"]);
    expect(await s.runtimeFor("love")!.readState(n => n.exportState().members.find(m => m.id === anaLove)?.pendingSafety))
      .toMatchObject({ verb: "report", targets: [benLove] });
    expect(await s.runtimeFor("love")!.readState(n => n.safetyReports())).toEqual([]);
  }, T);

  test("after a restart a yes still goes to the newest question: the newer app offer joins, and an older offer leaves the report first", async () => {
    const clock = new SimClock(START);
    const restart = async (s: NetworkService) => {
      await s.close();
      open.splice(open.indexOf(s), 1);
      const next = service(clock).s;
      await next.start();
      return next;
    };
    let { s } = service(clock);
    await s.start();
    const { ana, anaLove, benLove } = await metInLove(s, clock);
    await askWhoInLove(s, clock, ana, anaLove, benLove);
    expect(await text(s, clock, ana, "peon.biz")).toBe("join_asked");
    s = await restart(s);
    expect(await text(s, clock, ana, "yes")).toBe("joined");
    expect(await activeApps(ana)).toEqual(["career", "friendship", "love"]);
    expect(await s.runtimeFor("love")!.readState(n => n.safetyReports())).toEqual([]);

    const { ana: bea, anaLove: beaLove, benLove: calLove } = await metInLove(s, clock);
    expect(await text(s, clock, bea, "peon.biz")).toBe("join_asked");
    await askWhoInLove(s, clock, bea, beaLove, calLove);
    s = await restart(s);
    expect(await text(s, clock, bea, "yes")).toBe("handled");
    expect(await s.runtimeFor("love")!.readState(n => n.safetyReports())).toEqual([expect.objectContaining({ subjectId: calLove })]);
    expect(await activeApps(bea)).toEqual(["friendship", "love"]);
  }, T);

  test("a signup that waits from before the first membership is no app offer: a yes stays in the member's app, and the app name gets the offer first", async () => {
    const clock = new SimClock(START);
    const { s, directs } = service(clock);
    await s.start();
    const from = newPhone();
    expect(await text(s, clock, from, "slop.date")).toBe("join_asked");
    expect(await text(s, clock, from, "Ana, 30")).toBe("joined");
    await s.people.putPending({ phoneHash: s.accounts.phoneHash(from), kind: "join", app: "career", name: "Ana", age: 30, at: START - MINUTE });
    expect(await text(s, clock, from, "yes")).toBe("handled");
    expect(await activeApps(from)).toEqual(["love"]);
    expect(await text(s, clock, from, "peon.biz")).toBe("join_asked");
    expect(directs.at(-1)!.body).toContain("Reply yes to turn on");
    expect(await text(s, clock, from, "yes")).toBe("joined");
    expect(await activeApps(from)).toEqual(["career", "love"]);
  }, T);

  test("an answer to \"what are you looking for?\": each app wanted, refused or absent, then only the apps not refused", async () => {
    const clock = new SimClock(START);
    const { s } = service(clock);
    await s.start();
    const misses: unknown[] = [];
    for (const row of ROWS.filter((r): r is Extract<Row, { kind: "lookingFor" }> => r.kind === "lookingFor")) {
      const from = newPhone();
      expect(await text(s, clock, from, "hey")).toBe("join_asked");
      expect(await text(s, clock, from, "Mo, 30")).toBe("joined");
      await text(s, clock, from, row.text);
      const joined = async () => (await activeApps(from)).filter(a => a !== "ntwrk").sort((a, b) => ENROLL_ORDER.indexOf(a) - ENROLL_ORDER.indexOf(b));
      const first = await joined();
      const grants = await sql<{ app_id: string }[]>`select app_id from platform.consent_events where e164=${from} and source='looking_for'`;
      const consent = grants.map(r => r.app_id).sort((a, b) => ENROLL_ORDER.indexOf(a) - ENROLL_ORDER.indexOf(b));
      const approved = row.explicitChoice ? row.decision.apps : [];
      compare(misses, row.text, { reading: lookingForReading(row.text), interpreted: lookingFor(row.text), first, consent },
        { reading: row.reading, interpreted: row.decision.apps, first: approved, consent: approved });
      // For an interest without permission, a later explicit choice must still work.
      if (!row.explicitChoice && row.decision.apps.length) await text(s, clock, from, row.decision.apps.join(" and "));
      compare(misses, row.text, { apps: await joined() }, row.decision);
    }
    expect(misses).toEqual([]);
  }, T);
});
