// The production service (packages/network/service) against the local dev Postgres, in a database
// of its own per test process (the apps/observatory/test/pg.ts pattern). Nothing is sent: the
// default adapter is dry-run, and the Blooio adapter gets a fake provider. Skipped without Postgres.
import { setTimeout as sleep } from "node:timers/promises";
import { findExecutable } from "../../core/src/runtime/process.ts";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { appendFileSync, existsSync } from "node:fs";
import { DEFAULT_MODEL, defaultLLM, judgeLLM, LLMBudget, type ClientOptions } from "../../core/src/llm.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { serveHttp } from "../../core/src/runtime/http.ts";
import { DAY, HOUR, MINUTE, SimClock } from "@thenetwork/core";
import { signBlooioPayload } from "../../blooio/src/blooio/webhook.ts";
import type { SendRequest } from "../../blooio/src/types.ts";
import { GENERATOR_NAMES } from "../../engine/src/config.ts";
import { cloneTestDb, DEV_PG_PORT, devPgUp } from "../../db/dev-pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { importPublicEvents } from "../service/import-public-events.ts";
import { NetworkService, WEBHOOK_PATH, type ServiceOptions } from "../service/service.ts";
import { loadSnapshot } from "../service/snapshot.ts";
import { START } from "./mini.ts";
import { holdEveryItem, modelReviewJudge, simulatedReviewJudge, simulatedServiceJudge } from "../../engine/src/reviewJudge.ts";
import { createBackend, jsonLogger, loadConfig } from "../../../deploy/backend/backend.ts";
import { dayOf } from "../service/cost.ts";
import { engineAttemptBudget } from "../service/review-judge.ts";

const T = 300_000;
const core14Receipt = process.env.NETWORK_LT_CORE_14_RECEIPT;
const core14BudgetUsd = Number(process.env.NETWORK_LT_CORE_14_BUDGET_USD ?? 0);
if (core14Receipt && (!Number.isFinite(core14BudgetUsd) || core14BudgetUsd <= 0)) {
  throw new Error("The live NYC pair fixture needs a finite positive budget");
}
const core14Budget = new LLMBudget({ maxRequests: 4, maxCostMicro: Math.floor(core14BudgetUsd * 1_000_000) });
const pgAvailable = ["16", "17", "18"].some(v => existsSync(`/opt/homebrew/opt/postgresql@${v}/bin/pg_ctl`)) || !!findExecutable("pg_ctl");
const DB = `network_service_test_${process.pid}`;
const ADMIN_URL = `postgres://${process.env.USER ?? "postgres"}@localhost:${DEV_PG_PORT}/postgres`;
const URL_ = `postgres://${process.env.USER ?? "postgres"}@localhost:${DEV_PG_PORT}/${DB}`;
async function admin(q: string) { const sql = new SQL({ url: ADMIN_URL, max: 1 }); try { await sql.unsafe("set lock_timeout = '5s'"); await sql.unsafe(q); } finally { await sql.close(); } }

const SECRET = "whsec_service_test";
const TOKENS = "admin:adm-tok,reviewer:rev-tok,safety:saf-tok,analyst:ana-tok";
const CLIMB = "find a regular climbing partner";
interface Person { id: string; name: string; age: number | null; wants?: boolean }
const PEOPLE: Person[] = [
  { id: "a", name: "Ana Diaz", age: 30, wants: true }, { id: "b", name: "Ben Ito", age: 31, wants: true }, { id: "c", name: "Cy Moss", age: 29, wants: true },
  { id: "r", name: "Rae Kim", age: 33 }, { id: "u", name: "Uma Unknown", age: null },
];
const phone = (id: string) => `+1212555${String(100 + PEOPLE.findIndex(p => p.id === id)).padStart(4, "0")}`;

let sql: SQL;
const open: NetworkService[] = [];

/** A clean schema with the five members: rows in network.members, their phones, facets, wants and home area. */
async function reset() {
  await sql?.close();
  await cloneTestDb(DB, { skipUp: true });
  sql = new SQL({ url: URL_, max: 2 });
  const joined = new Date(START - 30 * 24 * HOUR);
  const prefs = { categoriesOptIn: ["social", "hobby", "professional", "events", "growth", "help"], quietHours: [21, 9], romanceOptIn: false, formats: ["one_to_one", "small_group", "event"], maxTravelMinutes: 45, onlyWhenAsked: false };
  for (const p of PEOPLE) {
    await sql`insert into network.members (id, name, home_city, home_area, account_status, age, prefs, joined_at) values (${p.id}, ${p.name}, 'nyc', 'Greenpoint', 'active', ${p.age}, ${prefs}::jsonb, ${joined})`;
    await sql`insert into network.channel_identities (member_id, channel, address, is_primary) values (${p.id}, 'imessage', ${phone(p.id)}, true)`;
    await sql`insert into network.presence (member_id, city, type, areas) values (${p.id}, 'nyc', 'home', '{Greenpoint}')`;
    for (const [kind, tag] of [["interest", "climbing"], ["interest", "hiking"], ["skill", "belaying"]] as const) {
      await sql`insert into network.facets (id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from)
        values (${`${p.id}:${kind}:${tag}`}, ${p.id}, ${kind}, ${tag}, ${`{${tag}}`}::text[], 'matchable', 'said', 'chat', 0.9, 'confirmed', ${joined})`;
    }
    if (p.wants) await sql`insert into network.intents (id, member_id, objective, category, horizon_days, status, created_at) values (${`${p.id}:want`}, ${p.id}, ${CLIMB}, 'hobby', 60, 'active', ${joined})`;
  }
}

function service(clock: SimClock, instance: string, more: Partial<ServiceOptions> = {}) {
  const s = new NetworkService({ url: URL_, clock, instance, tokens: TOKENS, webhookSecret: SECRET, network: { seed: 1 }, log: () => {}, ...more });
  open.push(s);
  return s;
}

let evt = 0;
/** A signed Blooio webhook (payload version 2026-10-01). Build the Request twice from one body for a provider retry. */
function signed(clock: SimClock, from: string, text: string) {
  const n = ++evt;
  const body = JSON.stringify({ id: `evt_${n}`, type: "message.received", api_version: "2026-10-01", created_at: clock.now(), organization_id: "org_test", data: { message_id: `msg_${n}`, sender: from, chat_id: from, text, protocol: "imessage" } });
  return { n, body, req: (sig = signBlooioPayload(SECRET, body, Math.floor(clock.now() / 1000))) => new Request(`http://127.0.0.1${WEBHOOK_PATH}`, { method: "POST", headers: { "content-type": "application/json", "x-blooio-signature": sig }, body }) };
}
async function say(s: NetworkService, clock: SimClock, id: string, text: string) {
  const res = await s.fetch(signed(clock, phone(id), text).req());
  expect(res.status).toBe(200);
  clock.advance(MINUTE);
  return (await res.json()).result as string;
}
const ONBOARD = ["hi!", "More time outdoors.", "Weekends, mostly.", "One-on-one is good."];
const staff = (s: NetworkService, token: string, method: string, path: string, body?: unknown) =>
  s.fetch(new Request(`http://127.0.0.1${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }));
const outbound = async (member: string) => (await sql`select id, body, status, type, opportunity_id, proactive, system from network.messages where direction = 'outbound' and member_id = ${member} order by ts, id`) as any[];

async function withEngineBudget(
  limits: { budgetUsd: string; maxRequests: string; concurrency?: number },
  run: (fixture: { clock: SimClock; attempts: string[]; s: NetworkService; tick(): Promise<void> }) => Promise<void>,
) {
  await reset();
  const clock = new SimClock(START);
  const attempts: string[] = [];
  const inference = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: async (req) => {
    expect(new URL(req.url).pathname).toBe("/v1/chat/completions");
    attempts.push(dayOf(clock.now()));
    return Response.json({ model: "gpt-6-luna", usage: { buyer_cost_micro: 1000, prompt_tokens: 40, completion_tokens: 30 },
      choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ reasoning: "The pair has a shared interest.",
        fit: 4, mutual_value: 4, capacity_realism: 4, timing: 4, social_comfort: 4, red_flags: 4, certainty: 4,
        dealbreaker: false, verdict: "no", match_probability: 0.25 }) } }] });
  } });
  const modelEnv = {
    SURPLUS_API_KEY: "synthetic-loopback-key", SURPLUS_BASE_URL: new URL("/v1", inference.url).href,
    JUDGE_PROVIDER: "openai", RECOMMENDER_PROVIDER: "surplus", RECOMMENDER_MODEL: "gpt-6-luna", LLM_MAX_RETRIES: "0",
  };
  const adminToken = "synthetic-local-judge-limit-admin-token";
  vi.stubEnv("OPENAI_API_KEY", undefined);
  for (const [key, value] of Object.entries(modelEnv)) vi.stubEnv(key, value);
  try {
    await sql`update platform.settings set value = 'staging' where key = 'environment'`;
    const s = service(clock, "judge-budget", {
      env: { ...modelEnv, PLATFORM_ENV: "staging", PLATFORM_HASH_KEY: "synthetic-platform-hash-key".repeat(2),
        NETWORK_ENGINE_JUDGE_BUDGET_USD: limits.budgetUsd, NETWORK_ENGINE_JUDGE_MAX_REQUESTS: limits.maxRequests },
      tokens: `admin:${adminToken}`, photoStorage: null, notify: false,
      network: { seed: 1, plans: false, growth: false, selective: false,
        engine: { floors: { fit: 0, mutualBenefit: 0, confidence: 0 }, retrieval: { minSim: 0 },
          thresholds: { byState: { normal: 0 } }, ...(limits.concurrency === undefined ? {} : { judge: { concurrency: limits.concurrency } }) } },
    });
    await s.start();
    expect((await staff(s, adminToken, "POST", "/matching", { on: true })).status).toBe(200);
    const config = loadConfig({ PLATFORM_ENV: "dev", DATABASE_URL: URL_ });
    const backend = createBackend({ svc: s, config, log: jsonLogger(() => {}), ping: async () => true, now: () => clock.now() });
    await run({ clock, attempts, s, tick: backend.tickAll });
  } finally {
    vi.unstubAllEnvs();
    await inference.stop(true);
  }
}

describe.skipIf(!pgAvailable)("network service (Postgres)", () => {
  beforeAll(async () => {
    if (!core14Receipt) await devPgUp();
    await admin(`drop database if exists ${DB} with (force)`);
    await admin(`create database ${DB}`);
    sql = new SQL({ url: URL_, max: 2 });
  }, T);
  afterEach(async () => {
    for (const s of open.splice(0)) await s.close();
  }, T);
  afterAll(async () => {
    await sql?.close();
    await admin(`drop database if exists ${DB} with (force)`).catch(() => {});
  });

  test.each([
    { limit: "spend", budgetUsd: "0.01", maxRequests: "8" },
    { limit: "requests", budgetUsd: "1", maxRequests: "1" },
  ])("backend matching honors the engine $limit limit and resumes after UTC rollover", async (limits) => {
    await withEngineBudget(limits, async ({ clock, attempts, s, tick }) => {
      for (const id of ["a", "b", "c"]) for (const line of ONBOARD) await say(s, clock, id, line);
      const firstDay = dayOf(clock.now());
      await sql`insert into network.cost_ledger (id, app_id, day, at, kind, provider, quantity, cost_usd, estimated, detail)
        values ('engine_judge_peer_usage', 'ntwrk', ${firstDay}, ${new Date(clock.now())}, 'llm', 'synthetic-peer', 1, 0.01, false,
          '{"purpose":"engine_judge"}'::jsonb)`;
      await tick();
      expect(attempts).toEqual([]);
      const [capped] = await sql<{ proposals: number; judge: { failures: number; selected: number } }[]>`select proposals,
        summary->'matchingJudge' as judge from network.matching_runs where app_id = 'ntwrk' order by at desc limit 1`;
      expect(capped?.proposals).toBeGreaterThan(0);
      expect(capped?.judge.failures).toBeGreaterThan(0);
      expect(capped?.judge.selected).toBeGreaterThan(0);

      clock.advance(DAY);
      const nextDay = dayOf(clock.now());
      expect(nextDay).not.toBe(firstDay);
      await tick();
      expect(attempts.length).toBeGreaterThan(0);
      expect(attempts.length).toBeLessThanOrEqual(Number(limits.maxRequests));
      expect(new Set(attempts)).toEqual(new Set([nextDay]));
      await expect.poll(async () => await sql<{ day: string; requests: number }[]>`select day::text as day, count(*)::int as requests
        from network.cost_ledger where app_id = 'ntwrk' and kind = 'llm' and detail->>'purpose' = 'engine_judge' group by day order by day`)
        .toEqual([{ day: firstDay, requests: 1 }, { day: nextDay, requests: attempts.length }]);
    });
  }, T);

  test("engine replicas share the last request across a restart, timeout and UTC rollover", async () => {
    await reset();
    const clock = new SimClock(START);
    const replica = new SQL({ url: URL_, max: 2 });
    const reserve = (db: SQL) => engineAttemptBudget(db, clock, "ntwrk", { maxRequests: 1, maxCostMicro: 10_000 });
    try {
      const decisions = await Promise.allSettled([reserve(sql)("fixture"), reserve(replica)("fixture")]);
      expect(decisions.filter(item => item.status === "fulfilled")).toHaveLength(1);
      expect(decisions.find(item => item.status === "rejected")).toMatchObject({ reason: { code: "budget" } });
      await expect(reserve(sql)("restart")).rejects.toMatchObject({ code: "budget" });
      clock.advance(DAY);
      const next = await reserve(replica)("new-day");
      await next.charge(1500);
      await next.charge(4000);
      const rows = await sql`select charged_micros::int as cost from network.engine_judge_reservations order by day`;
      expect(rows).toEqual([{ cost: null }, { cost: 1500 }]);
    } finally {
      await replica.close();
    }
  }, T);

  test("engine admission cannot use a prior UTC day after waiting for the budget lock", async () => {
    await reset();
    const clock = new SimClock(START);
    const reserve = engineAttemptBudget(sql, clock, "ntwrk", { maxRequests: 1, maxCostMicro: 10_000 });
    let result: Promise<unknown> | undefined;
    await sql.begin(async hold => {
      await hold`select pg_advisory_xact_lock(hashtext(${`engine-judge-budget:ntwrk:${dayOf(START)}`}))`;
      result = reserve("delayed").catch((error: unknown) => error);
      await expect.poll(async () => (await hold`select exists(select 1 from pg_locks blocked
        where blocked.locktype = 'advisory' and not blocked.granted and pg_backend_pid() = any(pg_blocking_pids(blocked.pid))) as waiting`)[0]?.waiting).toBe(true);
      clock.advance(DAY);
    });
    expect(await result).toMatchObject({ code: "budget" });
    await reserve("new-day");
    expect(await sql`select day::text as day from network.engine_judge_reservations`).toEqual([{ day: dayOf(clock.now()) }]);
  }, T);

  test("engine spend stays capped while its charged response waits to enter the ledger", async () => {
    await withEngineBudget({ budgetUsd: "0.001", maxRequests: "8", concurrency: 1 }, async ({ clock, attempts, s, tick }) => {
      await sql`update network.members set account_status = 'invited' where id not in ('a', 'b')`;
      for (const id of ["a", "b"]) for (const line of ONBOARD) await say(s, clock, id, line);
      const day = dayOf(clock.now());
      const runs = async () => (await sql<{ n: number }[]>`select count(*)::int as n from network.matching_runs where app_id = 'ntwrk'`)[0]!.n;
      const costs = async () => await sql<{ day: string; micros: number }[]>`select day::text as day, round(cost_usd * 1000000)::int as micros
        from network.cost_ledger where app_id = 'ntwrk' and kind = 'llm' and detail->>'purpose' = 'engine_judge'`;
      await sql.begin(async hold => {
        await hold`lock table network.cost_ledger in share mode`;
        await tick();
        expect(await runs()).toBe(1);
        expect(attempts).toEqual([day]);
        await expect.poll(async () => (await sql<{ n: number }[]>`select count(*)::int as n from pg_stat_activity
          where datname = current_database() and application_name = 'network-service:judge-budget' and wait_event_type = 'Lock'
            and query like 'insert into network.cost_ledger%'`)[0]!.n).toBe(1);
        expect(await costs()).toEqual([]);

        await sql`update network.members set account_status = 'active' where id = 'c'`;
        for (const line of ONBOARD) await say(s, clock, "c", line);
        expect(dayOf(clock.now())).toBe(day);
        await tick();
        expect(await runs()).toBe(2);
        expect(attempts).toEqual([day]);
      });
      await expect.poll(costs).toEqual([{ day, micros: 1000 }]);
    });
  }, T);

  test("inbound webhooks get dry-run replies; bad signatures, retries and strangers are refused; STOP and HELP are confirmed", async () => {
    await reset();
    const clock = new SimClock(START);
    const s = service(clock, "inbound");
    await s.start();
    expect(s.adapter.name).toBe("dry_run");

    const hi = signed(clock, phone("a"), "hi!");
    expect(await (await s.fetch(hi.req("t=1,v1=" + "0".repeat(64)))).json()).toEqual({ ok: false, error: "signature_stale" });
    expect((await sql`select count(*)::int as n from network.messages`)[0].n).toBe(0);
    const first = await s.fetch(hi.req());
    expect(first.status).toBe(200);
    expect((await first.json()).result).toBe("handled");
    const welcome = await outbound("a");
    expect(welcome.length).toBe(1);
    expect(welcome[0]).toMatchObject({ status: "dry_run", type: "onboarding", system: false });
    expect((await sql`select status, body from network.messages where id = ${`in:blooio:msg_${hi.n}`}`)[0]).toEqual({ status: "received", body: "hi!" });
    // A provider retry of the same delivery is handled once.
    expect((await (await s.fetch(hi.req())).json()).result).toBe("duplicate");
    expect((await outbound("a")).length).toBe(1);
    // Someone who is not a member, with no keyword on the shared line: The Network's join asks for name and age; nothing stored.
    expect((await (await s.fetch(signed(clock, "+19175550199", "hello?").req())).json()).result).toBe("join_asked");
    expect((await sql`select count(*)::int as n from network.messages`)[0].n).toBe(2);

    // The next answer continues onboarding (state was saved and loaded again).
    expect(await say(s, clock, "a", "More time outdoors.")).toBe("handled");
    expect((await outbound("a")).length).toBe(2);
    expect((await s.pg.load())!.members.find(m => m.id === "a")!.msgsIn).toBe(2);

    // STOP: the gateway's confirmation (system), the member row opted out. HELP: the help text.
    await say(s, clock, "b", "hi!");
    await say(s, clock, "b", "STOP");
    const b = await outbound("b");
    expect(b.at(-1)).toMatchObject({ system: true, status: "dry_run", type: "system" });
    expect((await sql`select opted_out from network.members where id = 'b'`)[0].opted_out).toBe(true);
    await say(s, clock, "c", "HELP");
    expect((await outbound("c")).at(-1)).toMatchObject({ system: true, type: "system" });
    // Invited but not joined (the invite gate has not let them in): not a member here; the join asks for name and age.
    await sql`update network.members set account_status = 'invited' where id = 'r'`;
    expect(await say(s, clock, "r", "hi!")).toBe("join_asked");
    expect((await sql`select count(*)::int as n from network.messages where member_id = 'r'`)[0].n).toBe(0);
  }, T);

  test("an under-13 decline keeps only the member id", async () => {
    await reset();
    const clock = new SimClock(START);
    const s = service(clock, "decline");
    // No age on the record is unknown, not under 13: asked once, nothing deleted (regression: the snapshot read a missing age as 0).
    await say(s, clock, "u", "hi");
    expect((await sql`select account_status from network.members where id = 'u'`)[0].account_status).toBe("active");
    expect((await outbound("u")).length).toBe(1); // "How old are you?"
    // Events that name them only in the payload (an opportunity's logs) go too; others' events stay.
    await sql`insert into network.events (at, actor_type, actor_id, type, payload) values
      (now(), 'agent', 'network', 'probe_answer', ${{ oppId: "o1", memberId: "u", yes: true }}::jsonb),
      (now(), 'agent', 'network', 'venue', ${{ oppId: "o1", participants: ["a", "u"] }}::jsonb),
      (now(), 'agent', 'network', 'probe_replaced', ${{ oppId: "o1", out: "u", in: "b" }}::jsonb),
      (now(), 'agent', 'network', 'gate_reason', ${{ members: ["u", "c"] }}::jsonb),
      (now(), 'agent', 'network', 'probe_answer', ${{ oppId: "o2", memberId: "a", yes: true }}::jsonb)`;
    await say(s, clock, "u", "I am 12 years old");
    const [row] = await sql`select name, age, account_status from network.members where id = 'u'`;
    expect(row).toEqual({ name: null, age: null, account_status: "removed" });
    for (const t of ["messages", "facets", "presence", "channel_identities"]) expect((await sql.unsafe(`select count(*)::int as n from network.${t} where member_id = 'u'`))[0].n).toBe(0);
    expect((await sql`select count(*)::int as n from network.events where actor_id = 'u' or object_id = 'u' or payload::text like '%"u"%'`)[0].n).toBe(0);
    expect((await sql`select count(*)::int as n from network.events where payload->>'oppId' = 'o2'`)[0].n).toBe(1);
    expect(s.net.isDeclined("u")).toBe(true);
    expect(await say(s, clock, "u", "hello?")).toBe("under_age");
    expect(await say(s, clock, "u", "Uma, 25")).toBe("under_age");
    expect((await sql`select account_status from network.members where id = 'u'`)[0].account_status).toBe("removed");
    expect((await sql`select count(*)::int as n from network.members where id <> 'u' and account_status = 'active'`)[0].n).toBe(PEOPLE.length - 1);
  }, T);

  test("staff API: roles, the matching switch, review through the API after a restart, then the next tick contacts the members", async () => {
    await reset();
    const clock = new SimClock(START);
    const a = service(clock, "first", { env: { PLATFORM_ENV: "dev", SURPLUS_API_KEY: "fixture" } });
    // Auth: no token, a wrong role, and the review mode that is never exposed.
    expect((await a.fetch(new Request("http://127.0.0.1/review"))).status).toBe(401);
    expect((await staff(a, "ana-tok", "GET", "/review")).status).toBe(403);
    expect((await staff(a, "rev-tok", "POST", "/matching", { on: true })).status).toBe(403);
    expect((await staff(a, "adm-tok", "POST", "/review-mode", { mode: "auto" })).status).toBe(404);
    const inline = service(clock, "inline", { network: { inlineJudge: simulatedReviewJudge({ exceptions: false }) } });
    expect(inline.main.net.judgeReviewer).toBe("review_judge");
    expect(Reflect.get(inline.main.net, "inlineJudge")).toBeUndefined();
    // A new Network starts with matching off; an admin turns it on.
    expect(await (await staff(a, "ana-tok", "GET", "/health")).json()).toMatchObject({
      matchingEnabled: false,
      reviewJudge: { qualified: null, adult: { state: "unavailable" }, minor: { state: "unavailable" } },
    });
    const injected = service(clock, "injected", { env: { PLATFORM_ENV: "dev", SURPLUS_API_KEY: "fixture" }, reviewJudge: holdEveryItem.judge });
    expect((await injected.health()).reviewJudge).toMatchObject({
      qualified: null, adult: { state: "injected" }, minor: { state: "injected" },
    });
    expect((await staff(a, "adm-tok", "POST", "/matching", { on: true })).status).toBe(200);

    // Onboarding and a member request through the webhook; a restart in the middle.
    for (const id of ["a", "b", "c", "r"]) for (const text of ONBOARD.slice(0, 2)) await say(a, clock, id, text);
    await a.close();
    const b = service(clock, "second", { reviewJudge: holdEveryItem.judge });
    for (const id of ["a", "b", "c", "r"]) for (const text of ONBOARD.slice(2)) await say(b, clock, id, text);
    for (const id of ["a", "b", "c", "r"]) {
      const bodies = (await outbound(id)).map(m => m.body);
      expect(new Set(bodies).size).toBe(bodies.length); // no welcome or question twice across the restart
    }
    expect(await say(b, clock, "r", "Anyone around who'd want to find a regular climbing partner? I'm near Greenpoint.")).toBe("handled");
    await b.reviewJudgeTick();

    const queue = await (await staff(b, "rev-tok", "GET", "/review")).json();
    const item = queue.items.find((i: any) => i.origin === "request");
    expect(item).toBeDefined();
    const oppId = item.oppId as string;
    const aboutOpp = async () => (await sql`select count(*)::int as n from network.messages where opportunity_id = ${oppId}`)[0].n;
    expect(await aboutOpp()).toBe(0); // nobody hears about it before review
    expect((await sql`select decision from network.review_items where opportunity_id = ${oppId}`)[0].decision).toBeNull();

    // An unknown decision is refused; approve works; the reviewer of record is the staff id.
    expect((await staff(b, "rev-tok", "POST", `/review/${oppId}`, { decision: "maybe", revision: item.revision })).status).toBe(400);
    clock.set(START + 90 * MINUTE); // 14:30 New York: every member's send window is open
    const ok = await staff(b, "rev-tok", "POST", `/review/${oppId}`, { decision: "approve", secondsSpent: 40, reviewer: "someone-else", revision: item.revision });
    expect(await ok.json()).toEqual({ ok: true });
    const [decision] = await sql`select decision, reviewer, seconds_spent from network.review_items where opportunity_id = ${oppId}`;
    expect(decision.decision).toBe("approve");
    expect(decision.reviewer).toMatch(/^token:reviewer#/);
    expect(decision.seconds_spent).toBe(40);
    expect(await b.tick()).toBe(true);
    // The requester (strong fit) is asked first which time works; the partner is probed after the answer.
    expect((await sql`select count(*)::int as n from network.events where type = 'probe_started' and object_id = ${oppId}`)[0].n).toBe(1);
    expect((await outbound("r")).at(-1)).toMatchObject({ type: "scheduling", status: "dry_run" });
    expect(await say(b, clock, "r", "Either works")).toBe("handled");
    expect(await b.tick()).toBe(true);
    const partner = (item.proposal.participants as string[]).find(p => p !== "r")!;
    expect((await outbound(partner)).filter(m => m.opportunity_id === oppId).map(m => m.type)).toEqual(["probe"]);
    // The requester's time question and the partner's probe (the time question names its opportunity).
    expect(await aboutOpp()).toBe(2);
    // Every staff action is in network.staff_audit (requested, then the result) and in the Network's logs.
    const audit = await sql`select action, actor, ok, detail->>'phase' as phase from network.staff_audit where action in ('review', 'config') order by id`;
    expect(audit.map((r: any) => `${r.action}:${r.phase}:${r.ok}`)).toEqual(["config:requested:true", "config:result:true", "review:requested:true", "review:result:true"]); // malformed input: 400 and no audit row (SVC-21)
    expect((await sql`select count(*)::int as n from network.events where type = 'review_decision' and actor_type = 'reviewer' and actor_id like 'token:reviewer#%'`)[0].n).toBe(1);
    expect((await sql`select count(*)::int as n from network.events where type = 'matching_switch' and actor_id like 'token:admin#%'`)[0].n).toBe(1);
    const held = (await (await staff(b, "rev-tok", "GET", "/review")).json()).items;
    expect(held).toEqual([expect.objectContaining({ origin: "engine", exception: expect.objectContaining({ verdict: "flag" }) })]);
    expect(held[0].oppId).not.toBe(oppId);
    expect((await sql`select count(*)::int as n from network.messages where opportunity_id = ${held[0].oppId}`)[0].n).toBe(0);
    const h = await (await staff(b, "ana-tok", "GET", "/health")).json();
    expect(h).toMatchObject({ ok: true, channel: "dry_run", reviewJudge: { awaiting: 0, exceptions: 1, exceptionsOverdue: 0 }, matchingEnabled: true, lockHolder: null });
    expect(h.lastTick.thisInstance).toEqual({ at: clock.now(), ran: true });
  }, T);

  const fridayCounter = Date.UTC(2026, 9, 9, 22);
  const sundayCounter = { start: Date.UTC(2026, 9, 11, 18), label: /Sunday.*2pm/i };
  const thursdayCounter = { start: Date.UTC(2026, 9, 8, 23), label: /Thursday.*7pm/i };
  test.each([
    { kind: "the requester declines the first time question", text: "No", expected: [], requesterDeclines: true },
    { kind: "separate yes and a refused time", text: "Yes, I'm interested. Friday at 6pm won't work. How about Sunday at 2pm instead?", expected: [sundayCounter] },
    { kind: "another clear assent", text: "Absolutely. Friday at 6pm won't work. How about Sunday at 2pm instead?", expected: [sundayCounter] },
    { kind: "a sole offered time and a named counter question", text: "Yes. That time won’t work for me. Would Sunday at 2pm work?", expected: [sundayCounter] },
    { kind: "an exact offered clock in the counter question", text: "Yes. Saturday at 10am won’t work for me. Would Sunday at 2pm work?", expected: [sundayCounter] },
    { kind: "a different refused clock", text: "Yes. Saturday at 11am won’t work for me. Would Sunday at 2pm work?", expected: [], noNewOffer: true },
    { kind: "interest whose invitation is not established", text: "I’m interested in the climbing invitation! That time won’t work for me. Would Sunday at 2pm work?", expected: [] },
    { kind: "a yes to an unrelated action", text: "Yes to getting updates. That time won’t work for me. Would Sunday at 2pm work?", expected: [] },
    { kind: "unrelated first-person interest", text: "I’d love to get updates. That time won’t work for me. Would Sunday at 2pm work?", expected: [] },
    { kind: "a recurring day instead of one named day", text: "Yes. That time won’t work for me. Would Sundays at 2pm work?", expected: [], noNewOffer: true },
    { kind: "bare alternative", text: "How about Sunday at 2pm instead?", expected: [] },
    { kind: "refused offered times and a bare alternative", text: "Neither of those works. How about Sunday at 2pm instead?", expected: [] },
    { kind: "conditional alternative", text: "Yes if Sunday at 2pm instead.", expected: [] },
    { kind: "joined refusal", text: "Yes. Friday at 6pm and Sunday at 2pm don't work. How about Thursday at 7pm instead?",
      expected: [thursdayCounter], excluded: [fridayCounter, sundayCounter.start] },
    { kind: "joined daypart refusal", text: "Yes. Friday at 6pm and Sunday afternoon don't work. How about Thursday at 7pm instead?",
      expected: [thursdayCounter], excluded: [fridayCounter, sundayCounter.start] },
    { kind: "restated clock and joined daypart refusal", text: "Yes. Friday at 6pm in the evening and Sunday afternoon don't work. How about Thursday at 7pm instead?",
      expected: [thursdayCounter], excluded: [fridayCounter, sundayCounter.start] },
    { kind: "linked either refusal", text: "Absolutely. Friday at 6pm won't work. Sunday at 2pm either. How about Thursday at 7pm instead?",
      expected: [thursdayCounter], excluded: [fridayCounter, sundayCounter.start] },
  ])("LT-CORE-14 keeps request scheduling consent explicit ($kind)", async ({ text, expected, excluded, noNewOffer, requesterDeclines }) => {
    await reset();
    await sql`update network.members set account_status = 'invited' where id not in ('a', 'b')`;
    const clock = new SimClock(START);
    const s = service(clock, "counter-time-consent", {
      reviewJudge: simulatedServiceJudge({ exceptions: false }),
      network: { seed: 1, maxNewPerDay: 0, plans: false, growth: false, selective: false,
        engine: { floors: { fit: 0, mutualBenefit: 0, confidence: 0 }, retrieval: { minSim: 0 }, thresholds: { byState: { normal: 0 } } },
      },
    });
    expect((await staff(s, "adm-tok", "POST", "/matching", { on: true })).status).toBe(200);
    for (const id of ["a", "b"]) for (const line of ONBOARD) await say(s, clock, id, line);
    await say(s, clock, "a", "Anyone around who'd want to find a regular climbing partner? I'm near Greenpoint.");
    const [item] = await sql<{ opportunity_id: string }[]>`select opportunity_id from network.review_items
      where app_id = 'ntwrk' and origin = 'request' and decision is null`;
    if (!item) throw new Error("The requested pair did not reach review");
    const oppId = item.opportunity_id;
    const messages = () => sql<{ member_id: string; type: string; body: string }[]>`select member_id, type, body
      from network.messages where app_id = 'ntwrk' and opportunity_id = ${oppId} and direction = 'outbound' order by ts, id`;
    expect(await messages()).toEqual([]);
    clock.set(START + 90 * MINUTE);
    await s.reviewJudgeTick();
    await s.tick();
    const initialMessages = await messages();
    expect(initialMessages.map(row => [row.member_id, row.type])).toEqual([["a", "scheduling"]]);
    if (requesterDeclines) {
      const opening = initialMessages[0]!.body;
      expect(opening).toMatch(/Which works for you: .*\?/);
      expect(opening).not.toMatch(/\b(?:Ana|Ben|Diaz|Ito)\b/);
      const choice = /\b(no) is completely fine\b/i.exec(opening)?.[1];
      expect(choice, "The requester's first time question must offer an easy decline").toBe(text);
      expect(await say(s, clock, "a", text)).toBe("handled");
      await s.tick();
      expect((await s.pg.load())?.opps.find(row => row.id === oppId)?.stage).toBe("closed");
      expect((await messages()).filter(row => row.member_id === "b")).toEqual([]);
      return;
    }
    expect(await say(s, clock, "a", "The first option works for me.")).toBe("handled");
    await s.tick();
    expect((await messages()).filter(row => row.member_id === "b").map(row => row.type)).toEqual(["probe"]);
    const proposal = async () => (await s.pg.load())?.opps.find(row => row.id === oppId);
    const offered = (await proposal())?.offered?.["b"] ?? [];
    expect(offered).toHaveLength(1);
    for (const start of excluded ?? []) expect(offered.map(option => option.start)).not.toContain(start);
    const firstCount = (await outbound("a")).length;

    const local = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: request => s.fetch(request) });
    try {
      const submit = async (reply: string) => {
        const { body, req } = signed(clock, phone("b"), reply);
        const response = await fetch(new URL(WEBHOOK_PATH, local.url), { method: "POST", headers: req().headers, body });
        expect(response.status).toBe(200);
        clock.advance(MINUTE);
      };
      await submit(text);
      const persisted = await proposal();
      const counterMessages = (await outbound("a")).slice(firstCount);
      if (noNewOffer) {
        expect(persisted?.stage).not.toBe("scheduled");
        expect(persisted?.counterProposed).toBeUndefined();
        expect(counterMessages.some(row => row.type === "scheduling")).toBe(false);
        return;
      }
      expect(persisted?.stage).toBe("probing");
      if (!expected.length) {
        expect(counterMessages).toEqual([]);
        expect(persisted?.counterProposed).toBeUndefined();
        expect(persisted?.status).toContainEqual(["b", "probing"]);

        await submit("Yes");
        const stillProbing = await proposal();
        expect(stillProbing?.stage).toBe("probing");
        expect(stillProbing?.meetingAt).toBeUndefined();
        expect(stillProbing?.status).toContainEqual(["b", "probing"]);
        expect((await outbound("a")).slice(firstCount)).toEqual([]);

        const [sole] = offered;
        if (!sole) throw new Error("The probe did not offer a time");
        await submit(`${sole.label} works for me.`);
        expect(await proposal()).toMatchObject({ stage: "scheduled", meetingAt: sole.start });
        return;
      }
      const starts = expected.map(slot => slot.start);
      expect(persisted?.picks?.["b"]).toEqual(starts);
      expect(persisted?.offered?.["a"]?.map(option => option.start)).toEqual(starts);
      expect(counterMessages.map(row => row.type)).toEqual(["scheduling"]);
      for (const slot of expected) expect(counterMessages[0]?.body).toMatch(slot.label);
      expect([...await messages(), ...counterMessages].map(row => row.body).join("\n")).not.toMatch(/\b(?:Ana|Ben|Diaz|Ito)\b/);
    } finally {
      await local.stop(true);
    }
  }, T);

  test.each(["engine", "request"] as const)("LT-CORE-14 qualifies the reviewed NYC pair (%s)", async origin => {
    await reset();
    await sql`update network.members set account_status = 'invited' where id not in ('a', 'b')`;
    await sql`update network.facets set privacy_scope = 'shareable' where id in ('a:interest:climbing', 'b:interest:climbing')`;
    if (origin === "engine") await sql`update network.members set account_status = 'invited' where id = 'b'`;
    const clock = new SimClock(START);
    const record = (entry: Record<string, unknown>) => {
      if (core14Receipt) appendFileSync(core14Receipt, JSON.stringify({ origin, ...entry }) + "\n");
    };
    const hooks = (purpose: "review" | "actor"): ClientOptions => ({
      budget: core14Budget, fallback: false, maxRetries: 0, timeoutMs: 25_000,
      onResponse: row => record({ purpose, provider: row.baseUrl.includes("surplusintelligence.ai") ? "surplus" : "openai",
        model: row.model, status: row.status, costMicro: row.costMicro, promptTokens: row.usage.promptTokens, completionTokens: row.usage.completionTokens,
        latencyMs: Math.max(0, Math.round(row.latencyMs)), ...(row.transportError ? { transportError: row.transportError } : {}) }),
    });
    const s = service(clock, `probe-order-${origin}`, {
      reviewJudge: core14Receipt ? modelReviewJudge(judgeLLM(hooks("review")), DEFAULT_MODEL) : simulatedServiceJudge({ exceptions: false }),
      env: { PLATFORM_ENV: "dev" },
      network: { seed: 1, maxNewPerDay: origin === "request" ? 0 : 1, plans: false, growth: false, selective: false,
        engine: { floors: { fit: 0, mutualBenefit: 0, confidence: 0 }, retrieval: { minSim: 0 }, thresholds: { byState: { normal: 0 } } },
      },
    });
    expect((await staff(s, "adm-tok", "POST", "/matching", { on: true })).status).toBe(200);
    for (const text of ONBOARD) await say(s, clock, "a", text);
    if (origin === "engine") {
      await s.main.tick();
      await sql`update network.members set account_status = 'active' where id = 'b'`;
    }
    for (const text of ONBOARD) await say(s, clock, "b", text);
    if (origin === "request") {
      await say(s, clock, "a", "Anyone around who'd want to find a regular climbing partner? I'm near Greenpoint.");
    } else {
      await s.main.tick();
    }
    const [item] = await sql<{ opportunity_id: string }[]>`select opportunity_id from network.review_items
      where app_id = 'ntwrk' and origin = ${origin} and decision is null`;
    if (!item) throw new Error(`No review item for ${origin} pair`);
    const opp = item.opportunity_id;
    const messages = () => sql<{ member_id: string; type: string; body: string }[]>`select member_id, type, body from network.messages
      where app_id = 'ntwrk' and opportunity_id = ${opp} and direction = 'outbound' order by ts, id`;
    expect(await messages()).toEqual([]);

    clock.set(START + 90 * MINUTE);
    await s.reviewJudgeTick();
    await s.tick();
    const [judgment] = await sql<{ verdict: string; prompt_version: string; reviewer: string; model: string | null }[]>`
      select verdict, prompt_version, reviewer, model from network.review_judgments
      where app_id = 'ntwrk' and opportunity_id = ${opp}`;
    expect(judgment).toBeDefined();
    const verdict = judgment!.verdict;
    const promptVersion = judgment!.prompt_version;
    if (verdict !== "approve") {
      expect(await messages()).toEqual([]);
      record({ verdict, promptVersion, qualified: false });
      expect(core14Receipt).toBeTruthy();
      return;
    }
    if (core14Receipt) {
      expect(judgment).toMatchObject({ reviewer: "review_judge", model: DEFAULT_MODEL });
    }
    const initialMessages = await messages();
    expect(initialMessages).toHaveLength(1);
    const [opening] = initialMessages;
    if (!opening) throw new Error("The first participant did not receive a question");
    const first = opening.member_id;
    const other = first === "a" ? "b" : "a";
    if (origin === "request") expect(first).toBe("a");
    const initial = (await s.pg.load())!.opps.find(row => row.id === opp);
    expect(initial?.status).toContainEqual([other, "queued"]);

    expect(await say(s, clock, first, "The first option works for me.")).toBe("handled");
    await s.tick();
    expect((await messages()).filter(row => row.member_id === other).map(row => row.type)).toEqual(["probe"]);
    const firstCount = (await outbound(first)).length;
    const offered = (await s.pg.load())!.opps.find(row => row.id === opp)?.offered?.[other];
    expect(offered).toHaveLength(1);
    const reply = core14Receipt ? await defaultLLM(hooks("actor")).chat([
      { role: "system", content: "Write a short SMS for a synthetic adult testing an anonymous climbing invitation. Start with a standalone Yes. Say the offered time won't work. Ask Would Sunday at 2pm work? Use three short sentences and no names or contact details." },
      { role: "user", content: `You want to meet the other climber. Only ${offered![0]!.label} was offered. You cannot make that time, and you can meet on Sunday at 2pm. Write the reply.` },
    ], { temperature: 0, maxTokens: 120, reasoningEffort: "low" })
      : `Yes. ${offered![0]!.label} won’t work for me. Would Sunday at 2pm work?`;
    expect(await say(s, clock, other, reply)).toBe("handled");
    const counter = (await outbound(first)).slice(firstCount);
    expect(counter).toEqual([expect.objectContaining({ type: "scheduling", body: expect.stringMatching(/Sunday.*2pm/i) })]);
    const anonymous = (await messages()).map(row => row.body).join("\n");
    expect(anonymous).toMatch(/climbing/i);
    expect(anonymous).not.toMatch(/\b(?:Ana|Ben|Diaz|Ito|hiking|belaying)\b|212.?555.?0199/i);

    await say(s, clock, first, "Yes. That time won’t work for me. Would Monday at 7pm work?");
    expect((await outbound(other)).map(row => String(row.body)).join("\n")).not.toMatch(/Monday.*7pm/i);
    const result = (await s.pg.load())!.opps.find(row => row.id === opp);
    if (result?.stage !== "closed") await say(s, clock, first, "No thanks. I don't want to meet.");
    expect((await s.pg.load())!.opps.find(row => row.id === opp)?.stage).toBe("closed");
    const finalMessages = (await messages()).map(row => row.body).join("\n");
    expect(finalMessages).not.toMatch(/\b(?:Ana|Ben|Diaz|Ito|hiking|belaying)\b/i);
    const outgoingDigits = finalMessages.replace(/\D/g, "");
    for (const id of ["a", "b"]) expect(outgoingDigits).not.toContain(phone(id).slice(-10));
    record({ verdict, promptVersion, qualified: true });
  }, T);

  // spec/standingIntent.md, "Changed matching evidence starts another standing intent search"
  test("a new eligible member rechecks standing intents on the same day and queues the proposal for the review judge", async () => {
    await reset();
    await sql`update network.members set account_status = 'invited' where id <> 'a'`;
    const clock = new SimClock(START);
    const options: Partial<ServiceOptions> = {
      network: { seed: 1, maxNewPerDay: 1, plans: false, growth: false, selective: false,
        engine: { floors: { fit: 0, mutualBenefit: 0, confidence: 0 }, retrieval: { minSim: 0 }, thresholds: { byState: { normal: 0 } } },
      },
    };
    const s = service(clock, "intent-search", options);
    expect((await staff(s, "adm-tok", "POST", "/matching", { on: true })).status).toBe(200);
    for (const text of ONBOARD) await say(s, clock, "a", text);
    const runCount = async () => (await sql<{ n: number }[]>`select count(*)::int as n from network.matching_runs where app_id = 'ntwrk'`)[0]!.n;
    expect(await s.tick()).toBe(true);
    expect(await runCount()).toBe(1);

    // A changed matchable facet does not need a new day. A private facet does not trigger a run.
    await sql`update network.facets set value = 'Indoor climbing' where id = 'a:interest:climbing'`;
    clock.advance(MINUTE);
    expect(await s.tick()).toBe(true);
    expect(await runCount()).toBe(2);
    await sql`insert into network.facets (id, member_id, kind, value, privacy_scope, provenance, status, valid_from)
      values ('a:private', 'a', 'fact', 'Private note', 'agent_private', 'said', 'confirmed', ${new Date(clock.now())})`;
    clock.advance(MINUTE);
    expect(await s.tick()).toBe(true);
    expect(await runCount()).toBe(2);

    await s.close();
    const restarted = service(clock, "intent-search-restarted", options);
    await restarted.start();
    clock.advance(MINUTE);
    expect(await restarted.tick()).toBe(true);
    expect(await runCount()).toBe(2);
    await sql`update network.members set account_status = 'active' where id = 'b'`;
    for (const text of ONBOARD) await say(restarted, clock, "b", text);
    expect(await restarted.tick()).toBe(true);
    expect(await runCount()).toBe(3);
    const queue = await (await staff(restarted, "rev-tok", "GET", "/review")).json();
    const item = queue.items.find((row: { origin: string }) => row.origin === "engine");
    expect(item).toBeDefined();
    expect([...item.proposal.participants].sort()).toEqual(["a", "b"]);
    expect((await sql`select id from network.messages where opportunity_id = ${item.oppId}`)).toHaveLength(0);

    // The next new member does not give the recheck another daily review slot.
    await sql`update network.members set account_status = 'active' where id = 'c'`;
    for (const text of ONBOARD) await say(restarted, clock, "c", text);
    expect(await restarted.tick()).toBe(true);
    expect(await runCount()).toBe(3);
  }, T);

  // spec/standingIntent.md, "Changed matching evidence starts another standing intent search"
  test("an earlier return to the matching market rechecks standing intents before the next day", async () => {
    await reset();
    await sql`update network.members set account_status = 'invited' where id not in ('a', 'b')`;
    await sql`insert into network.presence (member_id, city, type, areas, from_at, to_at)
      values ('b', 'sf', 'temporary', '{}', ${new Date(START - DAY)}, ${new Date(START + 30 * DAY)})`;
    const clock = new SimClock(START);
    const options: Partial<ServiceOptions> = { network: { seed: 1, maxNewPerDay: 1, plans: false, growth: false } };
    const first = service(clock, "intent-presence", options);
    expect((await staff(first, "adm-tok", "POST", "/matching", { on: true })).status).toBe(200);
    for (const id of ["a", "b"]) {
      for (const message of [ONBOARD[0]!, "I enjoy hiking, climbing, and cycling.", ...ONBOARD.slice(2)]) await say(first, clock, id, message);
    }
    const runCount = async () => (await sql<{ n: number }[]>`select count(*)::int as n from network.matching_runs where app_id = 'ntwrk'`)[0]!.n;
    expect(await first.tick()).toBe(true);
    expect(await runCount()).toBe(1);
    expect((await (await staff(first, "rev-tok", "GET", "/review")).json()).items).toEqual([]);
    await first.close();

    const restarted = service(clock, "intent-presence-restarted", options);
    await restarted.start();
    const returnedAt = clock.now() + MINUTE;
    await sql`update network.presence set to_at = ${new Date(returnedAt)} where member_id = 'b' and type = 'temporary'`;
    clock.set(returnedAt);
    expect(await restarted.tick()).toBe(true);
    expect(await runCount()).toBe(2);
    const queue = await (await staff(restarted, "rev-tok", "GET", "/review")).json();
    const item = queue.items.find((row: { origin: string }) => row.origin === "engine");
    expect(item).toBeDefined();
    expect([...item.proposal.participants].sort()).toEqual(["a", "b"]);
    expect((await sql`select id from network.messages where opportunity_id = ${item.oppId}`)).toHaveLength(0);

    clock.advance(MINUTE);
    expect(await restarted.tick()).toBe(true);
    expect(await runCount()).toBe(2);
  }, T);

  // spec/emptyIntentFollowup.md, "A pending follow-up uses current permission and the same live statement"
  test("an aged intent without a match gets one eligible solo next step across restart", async () => {
    await reset();
    await sql`update network.members set account_status = 'invited' where id <> 'a'`;
    const clock = new SimClock(START);
    const options = { network: { seed: 1, plans: false, growth: false, engine: { emptyStateDays: 10 } } };
    const s = service(clock, "empty-intent", options);
    expect((await staff(s, "adm-tok", "POST", "/matching", { on: true })).status).toBe(200);
    for (const message of ONBOARD) await say(s, clock, "a", message);
    const statedAt = START - 10 * DAY + 3 * HOUR;
    const objective = "Find a partner for my quiet north-wall climb";
    await sql`update network.intents set created_at = ${new Date(statedAt)}, objective = ${objective} where member_id = 'a'`;
    const sent = async () => (await outbound("a")).filter(message => message.type === "info" && message.body.includes("Show me public events"));

    clock.set(START + 90 * MINUTE);
    expect(await s.tick()).toBe(true);
    expect(await sent()).toHaveLength(0);

    // The result is old enough on the next day. The member's selected outreach preference wins.
    await sql`update network.members set prefs = jsonb_set(prefs, '{onlyWhenAsked}', 'true') where id = 'a'`;
    clock.advance(DAY);
    expect(await s.tick()).toBe(true);
    expect(await sent()).toHaveLength(0);

    await sql`update network.members set prefs = jsonb_set(prefs, '{onlyWhenAsked}', 'false') where id = 'a'`;
    const morning = START - 3 * HOUR - 30 * MINUTE;
    const pending = async (instance: NetworkService) => (await instance.pg.load())?.deferred.filter(entry => entry.o.hook?.t === "empty_intent");
    // The member's own 48-hour follow-up window has also passed.
    clock.set(morning + 3 * DAY);
    expect(await s.tick()).toBe(true);
    expect(await pending(s)).toHaveLength(1);
    expect(await sent()).toHaveLength(0);

    // Losing the intent's category before the send window cancels this deferred follow-up.
    await sql`update network.members set prefs = jsonb_set(prefs, '{categoriesOptIn}', (prefs->'categoriesOptIn') - 'hobby') where id = 'a'`;
    clock.advance(5 * HOUR);
    expect(await s.tick()).toBe(true);
    expect(await pending(s)).toHaveLength(0);
    expect(await sent()).toHaveLength(0);

    await sql`update network.members set prefs = jsonb_set(prefs, '{categoriesOptIn}', (prefs->'categoriesOptIn') || '["hobby"]') where id = 'a'`;
    clock.set(morning + 4 * DAY);
    expect(await s.tick()).toBe(true);
    expect(await pending(s)).toHaveLength(1);
    await s.close();
    const restarted = service(clock, "empty-intent-restarted", options);
    await restarted.start();
    clock.advance(5 * HOUR);
    expect(await restarted.tick()).toBe(true);
    const one = await sent();
    expect(one).toHaveLength(1);
    expect(one[0]).toMatchObject({ status: "dry_run", opportunity_id: null, proactive: true });
    expect(one[0].body).not.toContain(objective);
    expect((await restarted.pg.load())?.members.find(member => member.id === "a")?.unsol?.state).toEqual([clock.now()]);
    const audit = await sql`select payload from network.events where type = 'empty_intent_followup' order by id`;
    expect(audit).toHaveLength(1);
    expect(audit[0]?.payload).toMatchObject({ memberId: "a", intentId: "a:want", reason: expect.any(String) });
    expect(JSON.stringify(audit[0]?.payload)).not.toContain(objective);

    await restarted.close();
    const reopened = service(clock, "empty-intent-reopened", options);
    await reopened.start();
    clock.advance(DAY);
    expect(await reopened.tick()).toBe(true);
    expect(await sent()).toHaveLength(1);
  }, T);

  // spec/publicEventCatalog.md, "A successful complete scan replaces the previous source and expires if refresh stops"
  test.each(["current", "moved after queuing", "age lowered after queuing", "moved after acceptance"] as const)("publishes public Parks events and checks matching through dispatch (%s)", async listingState => {
    await reset();
    await sql`update network.members set account_status = 'invited' where id <> 'a'`;
    const clock = new SimClock(START);
    const delivered: SendRequest[] = [];
    const s = service(clock, "public-events", {
      adapter: () => new BlooioAdapter({
        from: "+12125550190", clock, env: {}, log: () => {},
        provider: { kind: "sim", send: async request => {
          delivered.push(request);
          return { providerMessageId: `public-event-${delivered.length}`, status: "queued" };
        } },
      }),
      network: { seed: 1, plans: false, growth: false, selective: false, engine: {
        generators: Object.fromEntries(GENERATOR_NAMES.map(name => [name, name === "event_anchor"])),
        floors: { fit: 0, mutualBenefit: 0, confidence: 0 }, retrieval: { minSim: 0 }, thresholds: { byGenerator: { event_anchor: 0 } },
      } },
    });
    expect((await staff(s, "adm-tok", "POST", "/matching", { on: true })).status).toBe(200);
    for (const message of ONBOARD) await say(s, clock, "a", message);
    const runCount = async () => (await sql<{ n: number }[]>`select count(*)::int as n from network.matching_runs where app_id = 'ntwrk'`)[0]!.n;
    expect(await s.tick()).toBe(true);
    expect(await runCount()).toBe(1);
    const fixture = {
      guid: "2257118", title: "Outdoor climbing 21+", categories: "Fitness | Climbing", location: "McCarren Park",
      starttime: "2026-10-07T18:00:00.000", endtime: "2026-10-07T19:00:00.000", coordinates: "40.7206,-73.9518",
      link: { url: "http://www.nycgovparks.org/events/2026/10/07/fitness" }, contact_phone: "unneeded value", description: "unneeded copy",
    };
    const fetchFixture: typeof fetch = async input => {
      const url = new URL(String(input));
      expect(`${url.origin}${url.pathname}`).toBe("https://data.cityofnewyork.us/resource/w3wp-dpdi.json");
      expect(url.searchParams.get("$select")).not.toContain("contact_phone");
      return Response.json([fixture, fixture, { ...fixture, guid: "2", title: "Kids yoga" },
        { ...fixture, guid: "3", location: "Virtual workshop" }, { ...fixture, guid: "4", endtime: fixture.starttime }]);
    };
    clock.advance(MINUTE);
    expect(await importPublicEvents(sql, clock, fetchFixture)).toEqual({ published: true, events: 1 });
    const publishedAt = clock.now();
    const snapshot = await s.runtimeFor("ntwrk")!.scoped(tx => loadSnapshot(tx, clock.now(), { app: "ntwrk", city: "nyc" }));
    expect(snapshot.events).toEqual([{
      id: "nyc-parks:2257118", title: "Outdoor climbing 21+", city: "nyc", area: "Williamsburg",
      start: Date.UTC(2026, 9, 7, 22), end: Date.UTC(2026, 9, 7, 23), tags: ["climbing", "fitness"], category: "hobby",
      listing: { venue: "McCarren Park", lat: 40.7206, lng: -73.9518, url: "https://www.nycgovparks.org/events/2026/10/07/fitness" },
    }]);
    expect((await loadSnapshot(sql, clock.now(), { app: "ntwrk", city: "sf" })).events).toBeUndefined();
    expect((await loadSnapshot(sql, clock.now(), { app: "ntwrk", purpose: "profile_review" })).events).toBeUndefined();
    expect(await s.tick()).toBe(true);
    expect(await runCount()).toBe(2);
    expect(await importPublicEvents(sql, clock, fetchFixture)).toEqual({ published: false, events: 0 });

    clock.advance(MINUTE);
    expect(await importPublicEvents(sql, clock, fetchFixture)).toEqual({ published: true, events: 1 });
    const lastFullScan = clock.now();
    clock.advance(MINUTE);
    await expect(importPublicEvents(sql, clock, async () => new Response(null, { status: 503 }))).rejects.toThrow("HTTP 503");
    await expect(importPublicEvents(sql, clock, async () => Response.json([], {
      status: 206, headers: { "content-range": "bytes 0-1/50" },
    }))).rejects.toThrow("HTTP 206");
    await expect(importPublicEvents(sql, clock, async () => Response.json([], {
      headers: { "content-range": "bytes 0-1/50" },
    }))).rejects.toThrow("did not return a full response");
    const invalidUtf8 = new TextEncoder().encode(JSON.stringify([{ ...fixture, title: "%" }]));
    invalidUtf8[invalidUtf8.indexOf("%".charCodeAt(0))] = 255;
    await expect(importPublicEvents(sql, clock, async () => new Response(invalidUtf8))).rejects.toThrow("UTF-8 JSON");
    // spec/publicEventCatalog.md, "A source id identifies a single normalized listing in each scan"
    const badScans = await Promise.allSettled([
      importPublicEvents(sql, clock, async () => Response.json([{ guid: fixture.guid, starttime: fixture.starttime }, null])),
      importPublicEvents(sql, clock, async () => Response.json([fixture, { ...fixture, location: "Transmitter Park" }])),
    ]);
    expect(badScans).toEqual([
      { status: "rejected", reason: expect.objectContaining({ message: expect.stringContaining("complete event listing") }) },
      { status: "rejected", reason: expect.objectContaining({ message: expect.stringContaining("conflicting listings") }) },
    ]);

    const megabyteOfSpaces = new Uint8Array(1024 * 1024).fill(32);
    const oversized = new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(new TextEncoder().encode("[]"));
      for (let i = 0; i < 9; i++) controller.enqueue(megabyteOfSpaces);
      controller.close();
    } });
    await expect(importPublicEvents(sql, clock, async () => new Response(oversized))).rejects.toThrow("scan byte cap");
    expect(await sql`select checked_at from network.public_event_imports where source='nyc-parks'`).toEqual([{ checked_at: new Date(lastFullScan) }]);
    expect((await s.runtimeFor("ntwrk")!.scoped(tx => loadSnapshot(tx, clock.now(), { app: "ntwrk", city: "nyc" }))).events).toEqual(snapshot.events);
    expect(await s.tick()).toBe(true);
    expect(await runCount()).toBe(2);
    expect((await loadSnapshot(sql, publishedAt + 2 * DAY + MINUTE, { app: "ntwrk" })).events).toBeUndefined();
    const [grants] = await sql`select has_table_privilege('network_service', 'network.public_events', 'SELECT') reader,
      has_table_privilege('network_service', 'network.public_events', 'INSERT') reader_can_publish,
      has_table_privilege('network_public_event_ingest', 'network.members', 'SELECT') publisher_can_read_members`;
    expect(grants).toEqual({ reader: true, reader_can_publish: false, publisher_can_read_members: false });

    // The reviewed opportunity names the publisher's end-to-end window. A moved listing cannot
    // authorize contact for the old opportunity even before the next tick notices the move.
    await sql`update network.members set account_status = 'active' where id = 'b'`;
    await sql`update network.members set account_status = 'active', age = 16 where id = 'c'`;
    for (const message of ONBOARD) await say(s, clock, "b", message);
    expect(await s.tick()).toBe(true);
    const eventInReview = async () => (await (await staff(s, "rev-tok", "GET", "/review")).json()).items.find(
      (row: { proposal: { kind: string } }) => row.proposal.kind === "event_coattend",
    );
    const pending = await eventInReview();
    const [latest] = await sql`select summary->'funnel' as funnel from network.matching_runs where app_id = 'ntwrk' order by at desc limit 1`;
    expect(pending, JSON.stringify({ funnel: latest?.funnel, gateReasons: (await s.pg.load())?.gateReasons })).toBeDefined();
    expect(pending?.proposal.window).toEqual({ start: Date.UTC(2026, 9, 7, 22), end: Date.UTC(2026, 9, 7, 23) });
    expect([...pending.proposal.participants].sort()).toEqual(["a", "b"]);
    clock.advance(MINUTE);
    expect(await importPublicEvents(sql, clock, async () => Response.json([{ ...fixture, location: "Transmitter Park", coordinates: "40.7273,-73.9606" }]))).toEqual({ published: true, events: 1 });
    const approval = await staff(s, "rev-tok", "POST", `/review/${pending.oppId}`, { decision: "approve", revision: pending.revision });
    expect(approval.status).toBe(409);
    expect(await approval.json()).toMatchObject({ reason: "public_event_changed" });
    expect(await sql`select id from network.messages where opportunity_id = ${pending.oppId}`).toHaveLength(0);

    // A fresh review cannot ignore a member's change to their event-format preference.
    clock.set(START + 90 * MINUTE);
    expect(await s.tick()).toBe(true);
    const preferenceReview = await eventInReview();
    expect(preferenceReview?.oppId).toBeDefined();
    expect(preferenceReview.oppId).not.toBe(pending.oppId);
    await sql`update network.members set prefs = jsonb_set(prefs, '{formats}', '["one_to_one"]') where id = 'b'`;
    const preferenceApproval = await staff(s, "rev-tok", "POST", `/review/${preferenceReview.oppId}`, { decision: "approve", revision: preferenceReview.revision });
    expect(preferenceApproval.status).toBe(409);
    expect(await preferenceApproval.json()).toMatchObject({ reason: "public_event_participant_ineligible" });
    expect(await sql`select id from network.messages where opportunity_id = ${preferenceReview.oppId}`).toHaveLength(0);
    clock.advance(MINUTE);
    expect(await s.tick()).toBe(true);
    expect(await eventInReview()).toBeUndefined();

    // After the member restores their preference, a new review and two choices book the event.
    await sql`update network.members set prefs = jsonb_set(prefs, '{formats}', '["one_to_one", "small_group", "event"]') where id = 'b'`;
    clock.advance(MINUTE);
    expect(await s.tick()).toBe(true);
    const replacement = await eventInReview();
    expect(replacement).toBeDefined();
    const messages = () => sql<{ member_id: string; body: string; type: string; status: string }[]>`select member_id, body, type, status
      from network.messages where direction = 'outbound' and opportunity_id = ${replacement.oppId} order by ts, id`;
    expect(await messages()).toHaveLength(0);
    const runtime = s.runtimeFor("ntwrk")!;
    const adapter = runtime.adapter as BlooioAdapter;
    const holdDispatch = listingState === "moved after queuing" || listingState === "age lowered after queuing";
    if (holdDispatch) await adapter.lineSafety("review", "fixture");
    expect((await staff(s, "rev-tok", "POST", `/review/${replacement.oppId}`, { decision: "approve", revision: replacement.revision })).status).toBe(200);
    expect(await s.tick()).toBe(true);
    const first = (await messages()).filter(m => m.type === "probe");
    expect(first).toHaveLength(1);
    expect(first[0]!.body).toContain("Outdoor climbing");
    expect(first[0]!.body).not.toMatch(/\b(Ana|Ben)\b/);
    if (holdDispatch) {
      const queued = async () => (await sql<{ id: string; status: string; attempts: number; next_attempt_at: Date }[]>`
        select id,status,attempts,next_attempt_at from platform.outbound where opportunity_id=${replacement.oppId}`)[0];
      const held = await queued();
      expect(held).toMatchObject({ status: "retry_scheduled", attempts: 0 });
      clock.advance(MINUTE);
      if (listingState === "moved after queuing") {
        expect(await importPublicEvents(sql, clock, async () => Response.json([{ ...fixture, starttime: "2026-10-07T19:00:00", endtime: "2026-10-07T20:00:00" }]))).toEqual({ published: true, events: 1 });
      } else {
        // spec/publicEventCatalog.md, "A queued event contact still needs the reviewed listing at final claim"
        const otherParticipant = first[0]!.member_id === "a" ? "b" : "a";
        await sql`update network.members set age = 20 where id = ${otherParticipant}`;
      }
      await adapter.lineSafety(undefined);
      clock.set(held!.next_attempt_at.getTime() + MINUTE);
      await runtime.deliver();
      expect(await queued()).toMatchObject({ status: "suppressed_ineligible", attempts: 0 });
      expect(delivered.some(request => request.idempotencyKey === `tn:${held!.id}`)).toBe(false);
      expect(await sql`select 1 from platform.person_sends where msg_id=${held!.id}`).toEqual([]);
      await s.close();
      return;
    }
    await say(s, clock, first[0]!.member_id, "A");
    expect(await s.tick()).toBe(true);
    const probes = (await messages()).filter(m => m.type === "probe");
    expect(probes.map(m => m.member_id).sort()).toEqual(["a", "b"]);
    expect((await messages()).filter(m => m.type === "proposal")).toHaveLength(0);
    if (listingState === "moved after acceptance") {
      clock.advance(MINUTE);
      expect(await importPublicEvents(sql, clock, fetchFixture)).toEqual({ published: true, events: 1 });
      expect(await s.tick()).toBe(true);
      expect(await s.tick()).toBe(true);
      const closed = (await s.pg.load())?.opps.find(o => o.id === replacement.oppId);
      expect(closed).toMatchObject({ stage: "closed", closedReason: "public_event_changed" });
      const released = (await messages()).filter(m => m.type === "cancellation");
      expect(released.map(m => m.member_id)).toEqual([first[0]!.member_id]);
      expect(released[0]!.body).not.toMatch(/Ana|Ben|Park|https:/);
      await s.close();
      return;
    }
    await say(s, clock, probes.find(m => m.member_id !== first[0]!.member_id)!.member_id, "A");
    expect(await s.tick()).toBe(true);
    const booked = (await s.pg.load())?.opps.find(o => o.id === replacement.oppId);
    expect(booked).toMatchObject({ stage: "scheduled", meetingAt: Date.UTC(2026, 9, 7, 22), venue: "Transmitter Park" });
    expect(booked?.status).toEqual(expect.arrayContaining([["a", "yes"], ["b", "yes"]]));
    expect(booked?.bookedTold?.toSorted()).toEqual(["a", "b"]);
    const confirmations = (await messages()).filter(m => m.type === "proposal");
    const dispatchTrace = await sql`select type, payload from network.events where type in ('guard_blocked', 'send_refused', 'venue') order by id`;
    expect(confirmations.map(m => m.member_id).sort(), JSON.stringify(dispatchTrace)).toEqual(["a", "b"]);
    for (const confirmation of confirmations) {
      expect(confirmation).toMatchObject({ status: "accepted", body: expect.stringContaining("Transmitter Park") });
      expect(confirmation.body).toContain("https://www.nycgovparks.org/events/2026/10/07/fitness");
      expect(delivered).toContainEqual(expect.objectContaining({ to: phone(confirmation.member_id), text: confirmation.body }));
    }
    await say(s, clock, "a", "I can't make it.");
    expect(await s.tick()).toBe(true);
    expect((await s.pg.load())?.opps.find(o => o.id === replacement.oppId)).toMatchObject({
      stage: "closed", closedFrom: "scheduled",
    });
    const cancellation = (await messages()).filter(m => m.type === "cancellation");
    expect(cancellation).toEqual([expect.objectContaining({ member_id: "b", status: "accepted" })]);
    expect(delivered.filter(r => r.to === phone("b") && r.text === cancellation[0]!.body)).toHaveLength(1);
    await s.close();
  }, T);

  test("an item past its review SLA expires unsent even when the reviewer acts before the next tick", async () => {
    await reset();
    const clock = new SimClock(START);
    const s = service(clock, "sla", { reviewJudge: holdEveryItem.judge });
    expect((await staff(s, "adm-tok", "POST", "/matching", { on: true })).status).toBe(200);
    for (const id of ["a", "b", "c", "r"]) for (const text of ONBOARD) await say(s, clock, id, text);
    expect(await say(s, clock, "r", "Anyone around who'd want to find a regular climbing partner? I'm near Greenpoint.")).toBe("handled");
    await s.reviewJudgeTick();
    const queue = await (await staff(s, "rev-tok", "GET", "/review")).json();
    const item = queue.items.find((i: any) => i.origin === "request");
    expect(item).toBeDefined();
    const oppId = item.oppId as string;

    // The SLA passes and no tick runs (one instance holds the lock, or the 60 s tick is still due).
    clock.set(item.deadline + MINUTE);
    const late = await staff(s, "rev-tok", "POST", `/review/${oppId}`, { decision: "approve", revision: item.revision });
    expect(late.status).toBe(409);
    expect(await late.json()).toEqual({ ok: false, reason: "review_expired" });
    expect((await sql`select decision from network.review_items where opportunity_id = ${oppId}`)[0].decision).toBe("expired");
    // A reroll cannot give the expired item a new deadline either.
    expect(await (await staff(s, "rev-tok", "POST", `/review/${oppId}`, { decision: "reroll", revision: item.revision })).json()).toEqual({ ok: false, reason: "not_in_review" });
    // Nothing about the item reaches a member, now or after the next tick.
    expect(await s.tick()).toBe(true);
    expect((await sql`select count(*)::int as n from network.events where type = 'probe_started' and object_id = ${oppId}`)[0].n).toBe(0);
    expect((await sql`select count(*)::int as n from network.messages where opportunity_id = ${oppId}`)[0].n).toBe(0);
  }, T);

  test("a decision at exactly the review deadline expires the item, the same as the tick", async () => {
    await reset();
    const clock = new SimClock(START);
    const s = service(clock, "sla-edge", { reviewJudge: holdEveryItem.judge });
    expect((await staff(s, "adm-tok", "POST", "/matching", { on: true })).status).toBe(200);
    for (const id of ["a", "b", "c", "r"]) for (const text of ONBOARD) await say(s, clock, id, text);
    expect(await say(s, clock, "r", "Anyone around who'd want to find a regular climbing partner? I'm near Greenpoint.")).toBe("handled");
    await s.reviewJudgeTick();
    const queue = await (await staff(s, "rev-tok", "GET", "/review")).json();
    const item = queue.items.find((i: any) => i.origin === "request");
    expect(item).toBeDefined();
    const oppId = item.oppId as string;

    clock.set(item.deadline);
    const edge = await staff(s, "rev-tok", "POST", `/review/${oppId}`, { decision: "approve", revision: item.revision });
    expect(edge.status).toBe(409);
    expect(await edge.json()).toEqual({ ok: false, reason: "review_expired" });
    expect((await sql`select decision from network.review_items where opportunity_id = ${oppId}`)[0].decision).toBe("expired");
  }, T);

  // spec/reviewDeadline.md, "A decision applies only to the revision the reviewer saw" (flow gap G6).
  test("a staff approval of the revision before a re-roll is refused as stale, contacts nobody, and keeps both audit rows", async () => {
    await reset();
    const clock = new SimClock(START);
    const s = service(clock, "stale", { reviewJudge: holdEveryItem.judge });
    expect((await staff(s, "adm-tok", "POST", "/matching", { on: true })).status).toBe(200);
    for (const id of ["a", "b", "c", "r"]) for (const text of ONBOARD) await say(s, clock, id, text);
    expect(await say(s, clock, "r", "Anyone around who'd want to find a regular climbing partner? I'm near Greenpoint.")).toBe("handled");
    await s.reviewJudgeTick();
    const queued = async () => (await (await staff(s, "rev-tok", "GET", "/review")).json()).items.find((i: any) => i.origin === "request");
    const seen = await queued();
    expect(seen).toMatchObject({ revision: 0 });
    const oppId = seen.oppId as string;
    clock.set(START + 90 * MINUTE); // every member's send window is open

    // A second reviewer re-rolls the item: the partner the first reviewer saw is swapped out.
    expect(await (await staff(s, "rev-tok", "POST", `/review/${encodeURIComponent(oppId)}`, { decision: "reroll", revision: 0 })).json()).toEqual({ ok: true });
    expect(await queued()).toBeUndefined();
    await s.reviewJudgeTick();
    const now = await queued();
    expect(now).toMatchObject({ oppId, revision: 1 });
    expect(now.proposal.participants).not.toEqual(seen.proposal.participants);

    // The first reviewer approves what they saw (revision 0): refused, nothing changes.
    const stale = await staff(s, "rev-tok", "POST", `/review/${encodeURIComponent(oppId)}`, { decision: "approve", revision: 0 });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ ok: false, reason: "review_stale" });
    expect((await sql`select decision from network.review_items where opportunity_id = ${oppId}`)[0].decision).toBeNull();
    expect(await s.tick()).toBe(true);
    expect((await sql`select count(*)::int as n from network.events where type = 'probe_started' and object_id = ${oppId}`)[0].n).toBe(0);
    expect((await sql`select count(*)::int as n from network.messages where opportunity_id = ${oppId}`)[0].n).toBe(0);
    const audit = await sql`select ok, detail->>'phase' as phase, detail->>'decision' as decision, (detail->>'revision')::int as revision, detail->>'reason' as reason
      from network.staff_audit where action = 'review' and target_id = ${oppId} order by id`;
    expect(audit.slice(-2)).toEqual([
      { ok: true, phase: "requested", decision: "approve", revision: 0, reason: null },
      { ok: false, phase: "result", decision: "approve", revision: 0, reason: "review_stale" },
    ]);

    // An approval of the revision the queue shows now goes through.
    expect(await (await staff(s, "rev-tok", "POST", `/review/${encodeURIComponent(oppId)}`, { decision: "approve", revision: 1 })).json()).toEqual({ ok: true });
    expect((await sql`select decision from network.review_items where opportunity_id = ${oppId}`)[0].decision).toBe("approve");
  }, T);

  test("staff health ignores a lock in another database and reports the current database owner", async () => {
    await reset();
    const clock = new SimClock(START);
    const serviceA = service(clock, "health-reader"), serviceB = service(clock, "local-health-owner");
    const otherDb = DB + "_foreign_health";
    await admin(`create database ${otherDb} template template0`);
    const url = new URL(URL_);
    url.pathname = "/" + otherDb;
    const foreign = new SQL({ url: url.href, max: 1, connection: { application_name: "foreign-health-owner" } });
    const health = async () => {
      const response = await staff(serviceA, "ana-tok", "GET", "/health");
      expect(response.status).toBe(200);
      return response.json();
    };
    try {
      await foreign.begin(async tx => {
        await tx`select pg_advisory_xact_lock(hashtext(${`network-tick-${serviceA.pg.id}`})::bigint)`;
        expect((await health()).lockHolder).toBeNull();
        await serviceB.pg.withLock(async () => {
          expect((await health()).lockHolder).toMatchObject({ application: "network-service:local-health-owner", pid: expect.any(Number) });
        });
        expect((await health()).lockHolder).toBeNull();
      });
    } finally {
      await foreign.close();
      await admin(`drop database if exists ${otherDb} with (force)`);
    }
  }, T);

  test("two instances never tick at once; the second sees the lock holder and skips", async () => {
    await reset();
    const clock = new SimClock(START);
    const x = service(clock, "svc-x"), y = service(clock, "svc-y");
    let active = 0, most = 0;
    for (const s of [x, y]) {
      const orig = s.net.tick.bind(s.net);
      s.net.tick = async now => { active++; most = Math.max(most, active); await sleep(25); try { await orig(now); } finally { active--; } };
    }
    const results: boolean[] = [];
    for (let i = 0; i < 4; i++) { clock.advance(MINUTE); results.push(...await Promise.all([x.tick(), y.tick()])); }
    expect(most).toBe(1);
    expect(results.filter(Boolean).length).toBeGreaterThanOrEqual(4);
    expect(results.some(r => !r)).toBe(true);
    // While x holds the lock (an inbound message or staff action), y's tick does nothing and /health names x.
    let release!: () => void;
    const held = x.pg.withLock(() => new Promise<void>(r => (release = r)));
    await sleep(50);
    expect(await y.tick()).toBe(false);
    expect((await y.health()).lockHolder?.application).toBe("network-service:svc-x");
    release(); await held;
    expect(await y.tick()).toBe(true);
  }, T);

  test("the Blooio adapter sends through the queue", async () => {
    const run = async (more?: (s: NetworkService, clock: SimClock) => Promise<void>) => {
      await reset();
      const clock = new SimClock(START);
      const sent: SendRequest[] = [];
      const provider = { kind: "blooio" as const, send: async (r: SendRequest) => { sent.push(r); return { providerMessageId: `p${sent.length}`, status: "queued" as const }; } };
      const s = service(clock, "blooio", { adapter: () => new BlooioAdapter({ from: "+12125550100", provider, clock, env: {}, log: () => {} }) });
      await s.start();
      await say(s, clock, "a", "hi!");
      await more?.(s, clock);
      const result = { sent, rows: await outbound("a"), health: await s.health() };
      await s.close();
      return result;
    };
    const live = await run();
    expect(live.sent.length).toBe(1);
    expect(live.sent[0]).toMatchObject({ to: phone("a"), text: live.rows[0].body, idempotencyKey: `tn:${live.rows[0].id}` });
    expect(live.rows[0].status).toBe("accepted");
    expect(live.health.refusals.channel).toEqual({});
    // An under-13 decline: the one kind decline reaches the provider; nothing about the member is stored.
    const declined = await run(async (s, clock) => { await say(s, clock, "u", "hi"); await say(s, clock, "u", "I am 12 years old"); });
    expect(declined.sent.filter(r => r.to === phone("u")).length).toBe(2);
    expect((await outbound("u")).length).toBe(0);
  }, T);

  test.each(["decline", "two yeses"])("Friends sends both anonymous probes after approval and waits for both yeses (%s)", async response => {
    await reset();
    await sql`insert into network.members (app_id, id, name, home_city, home_area, account_status, age, prefs, joined_at)
      select 'friends', 'friends-' || id, name, home_city, home_area, 'active', age, prefs, joined_at
      from network.members where app_id = 'ntwrk' and id in ('a', 'b')`;
    for (const id of ["a", "b"]) {
      const member = `friends-${id}`;
      await sql`insert into network.channel_identities (app_id, member_id, channel, address, is_primary)
        values ('friends', ${member}, 'imessage', ${phone(id)}, true)`;
      await sql`insert into network.presence (app_id, member_id, city, type, areas)
        values ('friends', ${member}, 'nyc', 'home', '{Greenpoint}')`;
      await sql`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from)
        values ('friends', ${member + "-interest"}, ${member}, 'interest', 'climbing', '{climbing,hiking,coffee}', 'shareable', 'said', 'chat', 1, 'confirmed', ${new Date(START - DAY)}),
          ('friends', ${member + "-verified"}, ${member}, 'fact', 'Verified', '{verify:liveness:pass,verify:age:pass}', 'agent_private', 'said', 'chat', 1, 'confirmed', ${new Date(START - DAY)})`;
    }
    const clock = new SimClock(START);
    const s = service(clock, "friends-symmetric", {
      id: "friends:nyc", webhookSecrets: { friends: SECRET },
      reviewJudge: simulatedServiceJudge({ exceptions: false }), env: { PLATFORM_ENV: "dev" },
      network: { seed: 1, maxNewPerDay: 1, plans: false, growth: false, selective: false,
        engine: { floors: { fit: 0, mutualBenefit: 0, confidence: 0 }, retrieval: { minSim: 0 }, thresholds: { byState: { normal: 0 } } },
      },
    });
    const reply = async (id: string, text: string) => {
      const { req, body } = signed(clock, phone(id), text);
      const res = await s.fetch(new Request(`http://127.0.0.1${WEBHOOK_PATH}/friends`, { method: "POST", headers: req().headers, body }));
      expect(res.status).toBe(200);
      clock.advance(MINUTE);
    };
    for (const id of ["a", "b"]) for (const text of ONBOARD) await reply(id, text);
    expect((await staff(s, "adm-tok", "POST", "/apps/friends/matching", { on: true })).status).toBe(200);
    clock.set(START + 90 * MINUTE);
    await s.main.tick({ forceMatching: true });
    const [review] = await sql<{ opportunity_id: string }[]>`select opportunity_id from network.review_items
      where app_id = 'friends' and origin = 'engine' and decision is null`;
    expect(review).toBeDefined();
    const id = review!.opportunity_id;
    const current = async () => (await s.pg.load())!.opps.find(o => o.id === id)!;
    const messages = () => sql<{ member_id: string; type: string; body: string }[]>`select member_id, type, body from network.messages
      where app_id = 'friends' and opportunity_id = ${id} and direction = 'outbound' order by member_id, ts`;
    expect(await messages()).toEqual([]);
    await s.reviewJudgeTick();
    await s.tick();
    const probes = await messages();
    expect(probes.map(row => [row.member_id, row.type])).toEqual([["friends-a", "probe"], ["friends-b", "probe"]]);
    for (const probe of probes) expect(probe.body).not.toMatch(/\b(?:Ana|Ben|Diaz|Ito)\b/i);
    if (response === "decline") {
      await reply("a", "No thanks. I don't want to meet.");
      expect((await current()).stage).toBe("closed");
      expect((await messages()).filter(row => row.type === "proposal")).toEqual([]);
      return;
    }
    await reply("a", "The first option works for me.");
    expect((await current()).stage).not.toBe("scheduled");
    expect((await messages()).filter(row => row.type === "proposal")).toEqual([]);
    await reply("b", "The first option works for me.");
    expect((await current()).stage).toBe("scheduled");
    expect((await messages()).filter(row => row.type === "proposal").map(row => row.member_id))
      .toEqual(["friends-a", "friends-b"]);
  }, T);
});
