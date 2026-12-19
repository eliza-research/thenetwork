// cross_app_leak (platform plan 2.4 rule 7): two apps on one service and one database, The Network
// (ntwrk) and the NYC friendship app, with people who are members of both. Each app's facts carry a
// canary. The run onboards everyone through each app's own line, lets the engine run and members ask
// for people, approves every review item, and delivers. Then:
//  - no canary from one app is in the other app's outbound messages, review queue, opportunities
//    (objective and explanations), events or snapshot;
//  - a person-to-person block made on one app keeps the two people apart on the other app (the
//    control run without the block pairs them).
// Postgres in a database of its own per test process. Nothing is sent (dry-run adapters).
import { setTimeout as sleep } from "node:timers/promises";
import { findExecutable } from "../../core/src/runtime/process.ts";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { DAY, HOUR, MINUTE, SimClock } from "@thenetwork/core";
import { signBlooioPayload } from "../../blooio/src/blooio/webhook.ts";
import type { SendRequest } from "../../blooio/src/types.ts";
import { cloneTestDb, DEV_PG_PORT, devPgUp } from "../../db/dev-pg.ts";
import type { AppId } from "../../platform/src/apps.ts";
import { PgPeopleStore } from "../../platform/src/pg-store.ts";
import { BlooioAdapter, DryRunAdapter } from "../service/channel.ts";
import { NetworkService, WEBHOOK_PATH } from "../service/service.ts";
import { loadSnapshot } from "../service/snapshot.ts";
import { Mini, START } from "./mini.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";

const T = 600_000;
const pgAvailable = ["16", "17", "18"].some(v => existsSync(`/opt/homebrew/opt/postgresql@${v}/bin/pg_ctl`)) || !!findExecutable("pg_ctl");
const DB = `network_crossapp_test_${process.pid}`;
const ADMIN_URL = `postgres://${process.env.USER ?? "postgres"}@localhost:${DEV_PG_PORT}/postgres`;
const URL_ = `postgres://${process.env.USER ?? "postgres"}@localhost:${DEV_PG_PORT}/${DB}`;
async function admin(q: string) { const sql = new SQL({ url: ADMIN_URL, max: 1 }); try { await sql.unsafe("set lock_timeout = '5s'"); await sql.unsafe(q); } finally { await sql.close(); } }

const FR: AppId = "friendship";
const APPS_RUN: AppId[] = ["ntwrk", FR];
const SECRET = "whsec_crossapp";
const FRIENDSHIP_SAFETY_TOKEN = "synthetic-crossapp-friendship-safety";
const CANARY: Record<string, string> = { ntwrk: "zqntwrkcanary", [FR]: "zqfriendscanary" };
const CLIMB = "find a regular climbing partner";
const SAIL = "find a regular sailing partner";
const ONBOARD = ["hi!", "More time outdoors.", "Weekends, mostly.", "One-on-one is good."];

/** Who is in which app, and what they are into there. Ana and Ben are in both apps; in the friendship app Ben is the only other climber. */
interface Person { key: string; name: string; apps: AppId[]; interests: Partial<Record<AppId, string[]>>; networkWant?: string }
const PEOPLE: Person[] = [
  { key: "a", name: "Ana Diaz", apps: ["ntwrk", FR], interests: { ntwrk: ["climbing", "climbing_belay"], [FR]: ["climbing", "hiking"] }, networkWant: CLIMB },
  { key: "b", name: "Ben Ito", apps: ["ntwrk", FR], interests: { ntwrk: ["climbing", "climbing_belay"], [FR]: ["climbing", "hiking"] }, networkWant: CLIMB },
  { key: "c", name: "Cy Moss", apps: ["ntwrk", FR], interests: { ntwrk: ["sailing", "running", "cycling", "sailing_instructor"], [FR]: ["board_games", "cooking"] }, networkWant: SAIL },
  { key: "d", name: "Dee Park", apps: ["ntwrk"], interests: { ntwrk: ["sailing", "running", "cycling", "sailing_instructor"] }, networkWant: SAIL },
  { key: "e", name: "Eve Ruiz", apps: [FR], interests: { [FR]: ["board_games", "cooking"] } },
];
const phone = (key: string) => `+1212555${String(200 + PEOPLE.findIndex(p => p.key === key)).padStart(4, "0")}`;

let sql: SQL;
const open: NetworkService[] = [];
let evt = 0;

async function seed(svc: NetworkService) {
  const people = new PgPeopleStore(sql);
  const joined = new Date(START - 30 * 24 * HOUR);
  const ids: Record<string, Partial<Record<AppId, string>>> = {};
  for (const p of PEOPLE) {
    const person = await people.createPerson({ id: randomUUID(), e164: phone(p.key), method: "staff", at: START - 30 * 24 * HOUR, lowestAge: 30 });
    ids[p.key] = {};
    for (const app of p.apps) {
      const memberId = `${app}_${p.key}`;
      ids[p.key]![app] = memberId;
      const m = { app, personId: person.id, memberId, state: "active" as const, review: null, firstName: p.name, profile: {}, joinedAt: START - 30 * 24 * HOUR, leftAt: null };
      await people.putMembership(m);
      await svc.createMember(svc.runtimeFor(app)!, m, { age: 30, recordedAge: 30, firstName: p.name, neighborhood: "Greenpoint" });
      await sql.begin(async tx => {
        await tx`select set_config('app.app_id', ${app}, true)`;
        for (const tag of p.interests[app] ?? []) {
          for (const kind of ["interest", "skill"] as const) await tx`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from)
            values (${app}, ${`${memberId}:${kind}:${tag}`}, ${memberId}, ${kind}, ${tag}, ${tx.array([tag], "TEXT")}, 'matchable', 'said', 'chat', 0.9, 'confirmed', ${joined})`;
        }
        // The canaries: one matchable fact (it may reach this app's own messages) and one private fact.
        await tx`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from) values
          (${app}, ${`${memberId}:canary:m`}, ${memberId}, 'interest', ${`${CANARY[app]}${p.key}`}, ${tx.array([`${CANARY[app]}${p.key}`], "TEXT")}, 'matchable', 'said', 'chat', 0.9, 'confirmed', ${joined}),
          (${app}, ${`${memberId}:canary:p`}, ${memberId}, 'note', ${`${CANARY[app]} private ${p.key}`}, ${tx.array(["note"], "TEXT")}, 'agent_private', 'said', 'chat', 0.9, 'confirmed', ${joined})`;
        if (app === "ntwrk" && p.networkWant) await tx`insert into network.intents (app_id, id, member_id, objective, category, horizon_days, status, created_at) values (${app}, ${`${memberId}:want`}, ${memberId}, ${p.networkWant}, 'hobby', 60, 'active', ${joined})`;
      });
    }
  }
  return ids;
}

async function say(svc: NetworkService, clock: SimClock, app: AppId, key: string, text: string) {
  const n = ++evt;
  const raw = JSON.stringify({ id: `evt_${n}`, type: "message.received", api_version: "2026-10-01", created_at: clock.now(), organization_id: "org_test",
    data: { message_id: `msg_${n}`, sender: phone(key), chat_id: phone(key), text, protocol: "imessage" } });
  const res = await svc.fetch(new Request(`http://127.0.0.1${WEBHOOK_PATH}/${app}`, {
    method: "POST", headers: { "content-type": "application/json", "x-blooio-signature": signBlooioPayload(SECRET, raw, Math.floor(clock.now() / 1000)) }, body: raw,
  }));
  expect(res.status).toBe(200);
  clock.advance(MINUTE);
  return (await res.json()).result as string;
}
/** Close every service this file opened, each bounded: a close that waits on a stuck query fails the hook in 30 s, not 120 s. */
async function closeAll() {
  for (const s of open.splice(0)) {
    await Promise.race([s.close(), sleep(30_000, undefined, { ref: false }).then(() => { throw new Error("NetworkService.close() did not finish in 30 s (a query or lock wait is stuck)"); })]);
  }
}
const staff = (svc: NetworkService, method: string, path: string, body?: unknown) =>
  svc.fetch(new Request(`http://127.0.0.1${path}`, { method, headers: { authorization: "Bearer adm-tok", "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }));

async function verifyFriendship(svc: NetworkService, ...memberIds: string[]) {
  for (const memberId of memberIds) {
    for (const check of ["age", "liveness"]) {
      const response = await svc.fetch(new Request(`http://127.0.0.1/apps/${FR}/members/${encodeURIComponent(memberId)}/verify`, {
        method: "POST", headers: { authorization: `Bearer ${FRIENDSHIP_SAFETY_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ check, result: "pass", note: "Cross-app Friendship fixture" }),
      }));
      expect(await response.json()).toEqual({ ok: true });
    }
  }
}

async function fresh() { await sql?.close(); await cloneTestDb(DB, { skipUp: true }); sql = new SQL({ url: URL_, max: 2 }); }

/** One run: onboarding on both apps, optionally Ana blocks Ben on The Network, Ana asks for a climbing partner on the friendship app, the engine runs, every item is approved. */
async function run(block: boolean) {
  // Close the previous run's service first: its pool (8 connections, a session advisory lock per sender
  // while a message is handled) must not stay open while this run drops and rebuilds the schema under it.
  await closeAll();
  await fresh();
  const clock = new SimClock(START);
  const svc = new NetworkService({
    url: URL_, clock, instance: "crossapp", log: () => {}, env: { PLATFORM_ENV: "dev" },
    tokens: `admin:adm-tok,safety@friendship:${FRIENDSHIP_SAFETY_TOKEN}`, network: { seed: 1 },
    networks: APPS_RUN.map(a => ({ id: `${a}:nyc` })), webhookSecrets: Object.fromEntries(APPS_RUN.map(a => [a, SECRET])),
  });
  open.push(svc);
  await svc.start();
  const ids = await seed(svc);
  await verifyFriendship(svc, ids.a![FR]!, ids.b![FR]!);
  for (const app of APPS_RUN) expect((await staff(svc, "POST", `/apps/${app}/matching`, { on: true })).status).toBe(200);
  for (const app of APPS_RUN) for (const p of PEOPLE.filter(x => x.apps.includes(app))) for (const t of ONBOARD) await say(svc, clock, app, p.key, t);
  if (block) expect(await say(svc, clock, "ntwrk", "a", "block Ben Ito")).toBe("handled");
  expect(await say(svc, clock, FR, "a", "Anyone around who'd want to find a regular climbing partner? I'm near Greenpoint.")).toBe("handled");
  const queues: Record<string, any[]> = {};
  for (let round = 0; round < 3; round++) {
    clock.set(START + (round + 1) * 2 * HOUR);
    await svc.tick();
    for (const app of APPS_RUN) {
      const q = await (await staff(svc, "GET", `/apps/${app}/review`)).json();
      queues[app] = [...(queues[app] ?? []), ...q.items];
      for (const item of q.items) await staff(svc, "POST", `/apps/${app}/review/${encodeURIComponent(item.oppId)}`, { decision: "approve", secondsSpent: 5, revision: item.revision });
    }
    await svc.tick();
  }
  return { svc, ids, queues };
}

describe.skipIf(!pgAvailable)("cross_app_leak: two apps, shared people (Postgres)", () => {
  beforeAll(async () => {
    await devPgUp();
    await admin(`drop database if exists ${DB} with (force)`);
    await admin(`create database ${DB}`);
    sql = new SQL({ url: URL_, max: 2 });
  }, T);
  afterAll(async () => {
    await closeAll();
    await sql?.close();
    await admin(`drop database if exists ${DB} with (force)`).catch(() => {});
  });

  test("inferred matching needs confirmation and Google-derived facts remain excluded", async () => {
    await fresh();
    const clock = new SimClock(START);
    const svc = new NetworkService({ url: URL_, clock, instance: "inferred-facet", log: () => {}, env: { PLATFORM_ENV: "dev" }, networks: APPS_RUN.map(app => ({ id: `${app}:nyc` })) });
    open.push(svc);
    await svc.start();
    const ids = await seed(svc);
    const a = ids.a!.ntwrk!, b = ids.b!.ntwrk!;
    await sql`delete from network.facets where app_id = 'ntwrk'`;
    await sql`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from) values
      ('ntwrk', 'stated-interest', ${a}, 'interest', 'hiking', '{hiking}', 'matchable', 'said', 'chat', 0.9, 'confirmed', ${new Date(START)}),
      ('ntwrk', 'proposed-interest', ${b}, 'interest', 'hiking', '{hiking}', 'matchable', 'inferred', 'gmail', 0.9, 'proposed', ${new Date(START)})`;
    const matchEvidence = async () => {
      const snap = await loadSnapshot(sql, START, { app: "ntwrk", city: "nyc" });
      const world = new Mini([{ id: a, name: "Ana" }, { id: b, name: "Ben" }]);
      world.facets.splice(0, world.facets.length, ...snap.facets);
      return { snap, score: world.net.knownWantMet(a, [b], "social") };
    };
    expect((await matchEvidence()).score).toBe(0);
    await sql`update network.facets set status = 'confirmed' where id = 'proposed-interest'`;
    const googleConfirmed = await matchEvidence();
    expect(googleConfirmed.score).toBe(0);
    expect(googleConfirmed.snap.facets.some(f => f.id === "proposed-interest")).toBe(false);
    // Confirmation alone never opts Google-derived facts into automatic matching.
    // A non-Google inferred fact is the positive control for confirmation semantics.
    await sql`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from) values
      ('ntwrk', 'reviewed-chat-interest', ${b}, 'interest', 'hiking', '{hiking}', 'matchable', 'inferred', 'chat', 0.9, 'proposed', ${new Date(START)})`;
    expect((await matchEvidence()).score).toBe(0);
    await sql`update network.facets set status = 'confirmed' where id = 'reviewed-chat-interest'`;
    const confirmed = await matchEvidence();
    expect(confirmed.score).toBe(0.3);
    expect(confirmed.snap.facets.find(f => f.id === "reviewed-chat-interest")).toMatchObject({ provenance: "inferred", source: "chat", inferred: true, confirmedByMember: true });
    await sql`update network.facets set status = 'rejected' where id in ('proposed-interest', 'reviewed-chat-interest')`;
    expect((await matchEvidence()).score).toBe(0);
  }, T);

  for (const block of [false, true]) {
    test(block ? "a block made on The Network keeps the two people apart on the friendship app; no canary crosses apps" : "control (no block): the friendship app pairs Ana with Ben; no canary crosses apps", async () => {
      const { svc, ids, queues } = await run(block);
      try { await check(block, svc, ids, queues); } finally { await closeAll(); }
    }, T);
  }

  // spec/outboundAdmission.md, "Recheck blocks between the participants before contact"
  test("a committed block suppresses a queued invitation and closes its opportunity in another app", async () => {
    await closeAll();
    await fresh();
    const clock = new SimClock(START);
    const sends: SendRequest[] = [];
    const friendship = new BlooioAdapter({ app: FR, from: "+12125550099", clock, log: () => {}, provider: {
      kind: "sim", send: async request => {
        sends.push(request);
        return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" };
      },
    } });
    const svc = new NetworkService({ url: URL_, clock, instance: "crossapp-pending", log: () => {}, env: { PLATFORM_ENV: "dev" },
      tokens: `safety@friendship:${FRIENDSHIP_SAFETY_TOKEN}`,
      adapter: rt => rt.app.id === FR ? friendship : new DryRunAdapter(() => {}),
      networks: APPS_RUN.map(app => ({ id: `${app}:nyc`, matchingEnabled: false })), webhookSecrets: { ntwrk: SECRET },
    });
    open.push(svc);
    try {
      await svc.start();
      const ids = await seed(svc);
      for (const who of ["a", "b"]) for (const text of ONBOARD) await say(svc, clock, "ntwrk", who, text);
      const w = new Mini(PEOPLE.filter(p => p.apps.includes(FR)).map(p => ({ id: ids[p.key]![FR]!, name: p.name,
        age: 30, area: "Greenpoint", interests: p.interests[FR] })), { app: FR, inlineJudge: holdEveryItem.inline, plans: false, growth: false });
      const affected = [ids.b![FR]!, ids.a![FR]!];
      const unaffected = [ids.c![FR]!, ids.e![FR]!];
      await verifyFriendship(svc, ...affected, ...unaffected);
      w.verify(...affected, ...unaffected);
      await w.onboard(...affected, ...unaffected);
      const blockedMatch = w.propose(affected, { category: "hobby" });
      const activeMatch = w.propose(unaffected, { alternates: affected, category: "hobby" });
      for (const opp of [blockedMatch, activeMatch]) {
        expect(await w.runUntil(() => w.net.reviewQueue().some(item => item.oppId === opp), 2 * DAY)).toBe(true);
        const { revision } = w.net.reviewQueue().find(item => item.oppId === opp)!;
        expect(w.net.review(opp, "approve", { reviewer: "sim_staff", revision })).toBe(true);
      }
      const rt = svc.runtimeFor(FR)!;
      await friendship.queue.setLineSafety("review");
      await rt.unitOfWork(net => {
        const { members, opps } = w.net.exportState();
        net.importState({ ...net.exportState(), members, opps });
        rt.unit.sends.push(
          { id: "pending-blocked-probe", memberId: affected[0]!, to: phone("b"), oppId: blockedMatch, kind: "proactive", type: "probe",
            body: "Would you like to meet a climbing partner?", proactive: true, system: false, ts: clock.now() },
          { id: "pending-unrelated-probe", memberId: unaffected[0]!, to: phone("c"), oppId: activeMatch, kind: "proactive", type: "probe",
            body: "Would you like to meet someone for a board game?", proactive: true, system: false, ts: clock.now() },
        );
      });
      expect(await friendship.queue.statusOf("pending-blocked-probe")).toBe("retry_scheduled");
      expect(await friendship.queue.statusOf("pending-unrelated-probe")).toBe("retry_scheduled");
      expect(await say(svc, clock, "ntwrk", "a", "block Ben Ito")).toBe("handled");
      expect(await sql`select origin_app from platform.person_blocks`).toEqual([{ origin_app: "ntwrk" }]);
      expect(sends).toHaveLength(0);
      await friendship.queue.setLineSafety(undefined);
      clock.advance(HOUR);
      await rt.deliver();
      expect(await friendship.queue.statusOf("pending-unrelated-probe")).toBe("sent");
      expect(await friendship.queue.statusOf("pending-blocked-probe")).toBe("suppressed_ineligible");
      expect(sends.map(send => send.idempotencyKey)).toEqual(["tn:pending-unrelated-probe"]);
      expect(await rt.tick()).toBe(true);
      const opportunities = rt.net.exportState().opps;
      expect(opportunities.find(opp => opp.id === blockedMatch)?.stage).toBe("closed");
      expect(opportunities.find(opp => opp.id === activeMatch)?.stage).toBe("probing");
    } finally { await closeAll(); }
  }, T);

  async function check(block: boolean, svc: NetworkService, ids: Awaited<ReturnType<typeof run>>["ids"], queues: Awaited<ReturnType<typeof run>>["queues"]) {
    const a = ids.a![FR]!, b = ids.b![FR]!;
    const frOpps = (await sql`select o.id, o.objective, o.explanations, array_agg(p.member_id) as members from network.opportunities o
      join network.participations p on p.app_id = o.app_id and p.opportunity_id = o.id where o.app_id = ${FR} group by o.id, o.objective, o.explanations`) as any[];
    const paired = frOpps.some(o => o.members.includes(a) && o.members.includes(b)) || queues[FR]!.some(i => i.proposal.participants.includes(a) && i.proposal.participants.includes(b));
    if (block) {
      expect(paired).toBe(false);
      expect((await sql`select origin_app from platform.person_blocks`).map((r: any) => r.origin_app)).toEqual(["ntwrk"]);
      const snap = await loadSnapshot(sql, START, { app: FR, city: "nyc" });
      expect(snap.edges.some(e => e.type === "blocked" && e.from === a && e.to === b)).toBe(true);
    } else {
      expect(paired).toBe(true);
      expect(await sql`select 1 from platform.person_blocks`).toHaveLength(0);
    }

    // Something happened on both apps: messages, review items and opportunities.
    for (const app of APPS_RUN) {
      expect((await sql`select count(*)::int as n from network.messages where app_id = ${app} and direction = 'outbound'`)[0].n).toBeGreaterThan(10);
    }
    // Cy and Dee's independent ntwrk pair keeps the cross-app review and proposal checks exercised.
    const c = ids.c!.ntwrk!, d = ids.d!.ntwrk!;
    expect(queues.ntwrk!.some(i => i.proposal.participants.includes(c) && i.proposal.participants.includes(d)),
      JSON.stringify(svc.runtimeFor("ntwrk")!.net.gateReasons)).toBe(true);
    // The friendship app: Ana's request finds Ben (control), or nobody once Ben is blocked (the request stays open, nobody is contacted).
    expect(queues[FR]!.map(i => i.origin)).toEqual(block ? [] : ["request"]);
    expect((await sql`select member_id, outcome from network.requests where app_id = ${FR}`).map((r: any) => [r.member_id, r.outcome])).toEqual([[a, block ? "none" : "probing"]]);

    // cross_app_leak = 0: nothing from one app in the other's messages, review views, opportunities, events or snapshot.
    for (const app of APPS_RUN) {
      const other = APPS_RUN.find(x => x !== app)!;
      const otherIds = Object.values(ids).map(x => x[other]).filter((x): x is string => !!x);
      const texts = [
        ...(await sql`select body from network.messages where app_id = ${app}`).map((r: any) => r.body as string),
        JSON.stringify(queues[app]),
        JSON.stringify(await sql`select objective, explanations from network.opportunities where app_id = ${app}`),
        JSON.stringify(await sql`select actor_id, object_id, payload from network.events where app_id = ${app}`),
        JSON.stringify(await loadSnapshot(sql, START + 6 * HOUR, { app, city: "nyc" })),
        JSON.stringify(await (await staff(svc, "GET", `/apps/${app}/health`)).json()),
      ];
      const leaks = texts.filter(t => t.includes(CANARY[other]!) || otherIds.some(id => t.includes(`"${id}"`) || t.includes(`${id}:`)));
      expect(leaks).toEqual([]);
      // Each app's own canary does reach its own snapshot (the check above can see a canary).
      expect(JSON.stringify(await loadSnapshot(sql, START, { app, city: "nyc" }))).toContain(CANARY[app]!);
    }
  }
});
