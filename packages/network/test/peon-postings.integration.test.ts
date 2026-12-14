// spec/postingPolicy.md, "Story: Only the manager's own text controls a job posting"
// peon job postings end to end through NetworkService on Postgres (#9): a hiring manager joins peon by
// text on the shared line, posts a job by text, gets the read-back, and the posting is saved only on
// their yes (network.intents and network.facets rows, in the unit's transaction). A new service on the
// same database (a restart) sees the posting as a job seat. A 15-year-old who joins peon cannot post.
// The staff API (service/postings.ts jobPostingRoutes, mounted by the service under /apps/peon after
// staff authentication) verifies the employer, refuses a minor's posting, and closes the posting (the
// seat then has no opening). The reader keeps a full dollar range and refused work terms, picks the named
// post when one title contains another, and a stale yes cannot reopen a job that staff closed
// (spec/postingPolicy.md). Postgres in a database of its own; dry-run sends; fictional numbers
// (+1 212 555 01xx). Nothing is sent.
import { findExecutable } from "../../core/src/runtime/process.ts";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { existsSync } from "node:fs";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { DAY, HOUR, MINUTE, SimClock } from "@thenetwork/core";
import { businessSeats } from "@thenetwork/engine";
import { signBlooioPayload } from "../../blooio/src/blooio/webhook.ts";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { cloneTestDb, DEV_PG_PORT } from "../../db/dev-pg.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { businessHooks } from "../service/packs.ts";
import { NetworkService, WEBHOOK_PATH } from "../service/service.ts";
import { loadSnapshot } from "../service/snapshot.ts";
import { POSTING_COPY, isPostingCommand, parsePosting, readPostingText, type JobPosting } from "../src/jobs.ts";
import { readHireEvidence } from "../src/peon-hire-dispatch.ts";
import { Mini, START } from "./mini.ts";

const T = 300_000;
const pgAvailable = ["16", "17", "18"].some(v => existsSync(`/opt/homebrew/opt/postgresql@${v}/bin/pg_ctl`)) || !!findExecutable("pg_ctl");
const USER = process.env.USER ?? "postgres";
const DB = `network_peon_postings_test_${process.pid}`;
const ADMIN_URL = `postgres://${USER}@localhost:${DEV_PG_PORT}/postgres`;
const URL_ = `postgres://${USER}@localhost:${DEV_PG_PORT}/${DB}`;
async function admin(q: string) { const sql = new SQL({ url: ADMIN_URL, max: 1 }); try { await sql.unsafe("set lock_timeout = '5s'"); await sql.unsafe(q); } finally { await sql.close(); } }

const SECRET = "whsec_peon_postings";
const TURN_SECRET = "peon-postings-signed-turn-fixture";
const ROWAN = "+12125550171", KAI = "+12125550172";

let sql: SQL;
let svc: NetworkService | undefined;
let evt = 0;

async function text(s: NetworkService, clock: SimClock, from: string, body: string) {
  const n = ++evt;
  const raw = JSON.stringify({ id: `evt_${n}`, type: "message.received", api_version: "2026-10-01", created_at: clock.now(), organization_id: "org_test", data: { message_id: `msg_${n}`, sender: from, chat_id: from, text: body, protocol: "imessage" } });
  const res = await s.fetch(new Request(`http://127.0.0.1${WEBHOOK_PATH}`, { method: "POST", headers: { "content-type": "application/json", "x-blooio-signature": signBlooioPayload(SECRET, raw, Math.floor(clock.now() / 1000)) }, body: raw }));
  expect(res.status).toBe(200);
  clock.advance(MINUTE);
}
async function turn(s: NetworkService, clock: SimClock, from: string, body: string) {
  const messageId = `turn_${++evt}`;
  const payload: TurnRequest = { messageId, from, text: body, receivedAt: clock.now(), channel: "blooio", to: null, transport: "sms" };
  const raw = JSON.stringify(payload);
  const res = await s.fetch(new Request(`http://127.0.0.1${TURN_PATH}`, { method: "POST", body: raw, headers: {
    "content-type": "application/json",
    ...await svcSign(TURN_SECRET, { method: "POST", path: TURN_PATH, id: messageId, body: raw, nowS: Math.floor(clock.now() / 1000) }),
  } }));
  expect(res.status).toBe(200);
  clock.advance(MINUTE);
  return (await res.json() as { replies: string[] }).replies;
}
const memberId = async (e164: string, app: "peon" | "ntwrk" = "peon") =>
  ((await sql`select m.id from network.members m join platform.phone_identities ph on ph.person_id = m.person_id where m.app_id = ${app} and ph.e164 = ${e164}`)[0] as { id: string } | undefined)?.id;
const last = async (id: string) =>
  ((await sql`select body from network.messages where app_id = 'peon' and member_id = ${id} and direction = 'outbound' order by ts desc, id desc limit 1`)[0] as { body: string } | undefined)?.body ?? "";
const postings = async (id: string) => (await sql`select id, status, objective, details from network.intents where app_id = 'peon' and member_id = ${id} and details like 'peon:job%' order by id`) as any[];

function service(clock: SimClock) {
  return new NetworkService({
    url: URL_, clock, instance: "peon-postings", log: () => {}, env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: TURN_SECRET }, networks: [{ id: "ntwrk:nyc" }, { id: "peon:nyc" }],
    tokens: "admin:adm-tok,reviewer:rev-tok", webhookSecret: SECRET, network: { seed: 1 }, photoStorage: null, notify: false,
    adapter: () => new DryRunAdapter(() => {}),
  });
}

describe.skipIf(!pgAvailable)("peon postings: text intake, restart, staff API (NetworkService, Postgres)", () => {
  beforeAll(async () => {
    await cloneTestDb(DB);
    sql = new SQL({ url: URL_, max: 2 });
  }, T);
  afterAll(async () => {
    await svc?.close().catch(() => {});
    await sql?.close();
    await admin(`drop database if exists ${DB} with (force)`).catch(() => {});
  });

  test("an in-person job needs its own supported worksite before posting", async () => {
    const clock = new SimClock(START);
    const s = service(clock);
    await s.start();
    try {
      const manager = "+12125550173";
      await text(s, clock, manager, "peon");
      await text(s, clock, manager, "Mina, 32");
      const id = (await memberId(manager))!;
      const request = "We're hiring a data analyst, level 2, 2 openings, $90k-$120k";
      for (const site of ["onsite", "hybrid in forest hills", "hybrid in Jersey City, but I live in Brooklyn"]) {
        await text(s, clock, manager, `${request}, ${site}`);
        expect(await last(id)).toBe(POSTING_COPY.askArea);
        expect(await postings(id)).toHaveLength(0);
      }
      await text(s, clock, manager, "yes");
      expect(await last(id)).toBe(POSTING_COPY.askArea);
      expect(await postings(id)).toHaveLength(0);
      await text(s, clock, manager, "Williamsburg");
      expect(await last(id)).toMatch(/hybrid in Williamsburg/);
      await text(s, clock, manager, "yes");
      const [job] = await postings(id);
      expect(job).toMatchObject({ status: "active", objective: "Hire: data analyst" });
      const tags = async () => (await sql`select tags from network.facets where app_id='peon' and member_id=${id} and ${`peon:posting:${job.id}`} = any(tags)`).flatMap(row => row.tags);
      expect(await tags()).toContain("peon:area:williamsburg");
      await text(s, clock, manager, "Update my data analyst post: hybrid in Newark");
      expect(await last(id)).toBe(POSTING_COPY.askArea);
      expect(await tags()).toContain("peon:area:williamsburg");
      await text(s, clock, manager, "remote");
      expect(await last(id)).toMatch(/remote/);
      await text(s, clock, manager, "yes");
      expect(await tags()).toContain("peon:mode:remote");
      expect(await tags()).not.toContain("peon:area:williamsburg");
    } finally { await s.close(); }
  }, T);

  test("a job post by text is read back, saved on the yes, kept across a restart, and closed by staff", async () => {
    const clock = new SimClock(START);
    let s = svc = service(clock);
    await s.start();

    // ---- Join peon by keyword, then post by text: the read-back first, nothing saved yet.
    await text(s, clock, ROWAN, "peon");
    await text(s, clock, ROWAN, "Rowan, 34");
    const rowan = (await memberId(ROWAN))!;
    expect(rowan).toEqual(expect.any(String));
    // spec/postingPolicy.md, "The low end of the pay range comes first": the full dollar range is kept.
    await text(s, clock, ROWAN, "We're hiring a senior data analyst, 2 openings, $90,500-$120,750, hybrid, not remote, in Brooklyn. No sponsorship available. Must have SQL level 4 and SQL level 2");
    expect(await last(rowan)).toMatch(/^Here's your job post: Senior data analyst, 2 openings, \$90\.5k-\$120\.75k a year, hybrid in Brooklyn\..*Visa sponsorship: no\..*Reply yes to post it/);
    expect(await postings(rowan)).toHaveLength(0);

    // ---- The yes saves it: the intent and the facets tagged with its id, on the manager.
    await text(s, clock, ROWAN, "yes");
    expect(await last(rowan)).toMatch(/^Posted: senior data analyst\./);
    const [p] = await postings(rowan);
    expect(p).toMatchObject({ status: "active", objective: "Hire: senior data analyst", details: "peon:job" });
    const tags = ((await sql`select tags from network.facets where app_id = 'peon' and member_id = ${rowan} and ${`peon:posting:${p.id}`} = any(tags)`) as any[]).flatMap(r => r.tags as string[]);
    for (const t of ["peon:family:senior_data_analyst", "peon:seniority:3", "peon:pay:90.5-120.75", "peon:mode:hybrid", "peon:area:brooklyn", "peon:must:sql:4", "peon:sponsors:no", "peon:openings:2"]) expect(tags).toContain(t);
    expect(tags).not.toContain("peon:must:sql:2");

    // ---- A 15-year-old may join peon but cannot post a job.
    await text(s, clock, KAI, "peon");
    await text(s, clock, KAI, "Kai, 15");
    const kai = (await memberId(KAI))!;
    expect(kai).toEqual(expect.any(String));
    await text(s, clock, KAI, "We're hiring a cashier, 1 opening, $30k-$35k, onsite in Queens");
    expect(await last(kai)).toBe(POSTING_COPY.adultsOnly);
    expect(await postings(kai)).toHaveLength(0);

    // ---- A restart: a new service on the same database sees the posting as a job seat with its openings.
    await s.close();
    s = svc = service(clock);
    await s.start();
    let snap = await loadSnapshot(sql, clock.now(), { app: "peon", city: "nyc" });
    const seat = `job:${p.id}`;
    expect(snap.members.some(m => m.id === seat)).toBe(true);
    expect(snap.facets.find(f => f.id === `${seat}:openings`)?.tags).toEqual(["peon:openings:2"]);

    // ---- The staff API on the production service: authentication, roles and audit first.
    const callAs = async (token: string | undefined, method: string, path: string, b?: unknown) => {
      const headers: Record<string, string> = { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(b ? { "content-type": "application/json" } : {}) };
      const res = await s.fetch(new Request(`http://127.0.0.1/apps/peon${path}`, { method, headers, ...(b ? { body: JSON.stringify(b) } : {}) }));
      return { status: res.status, body: await res.json() as any };
    };
    const call = (method: string, path: string, b?: unknown) => callAs("adm-tok", method, path, b);
    const verifyPath = `/employers/${encodeURIComponent(rowan)}/verify`;
    expect((await callAs(undefined, "POST", verifyPath, { company: "Acme", note: "called the office" })).status).toBe(401);
    expect((await callAs("rev-tok", "POST", verifyPath, { company: "Acme", note: "called the office" })).status).toBe(403);
    const listPath = `/postings?managerId=${encodeURIComponent(rowan)}`;
    expect((await callAs(undefined, "GET", listPath)).status).toBe(401);
    expect(await callAs("rev-tok", "GET", listPath)).toMatchObject({ status: 200, body: { ok: true } });
    // ---- Verify the employer, refuse a minor's posting, close the posting.
    expect((await call("POST", verifyPath, { company: "Acme", note: "called the office" })).body.ok).toBe(true);
    const audited = await sql`select ok, detail->>'phase' as phase from network.staff_audit where app_id = 'peon' and action = 'verify_employer' and target_id = ${rowan} order by id`;
    expect(audited).toEqual([{ ok: true, phase: "requested" }, { ok: true, phase: "result" }]);
    const minor = await call("POST", "/postings", { managerId: kai, title: "cashier", seniority: 1, openings: 1, payMin: 30, payMax: 35, mode: "onsite", area: "queens" });
    expect(minor).toMatchObject({ status: 409, body: { ok: false, reason: "adults_only" } });
    const listed = await call("GET", `/postings?managerId=${encodeURIComponent(rowan)}`);
    expect(listed.body.postings).toHaveLength(1);
    expect(listed.body.postings[0]).toMatchObject({ id: p.id, title: "senior data analyst", openings: 2, payMin: 90.5, payMax: 120.75, mode: "hybrid", sponsors: false, status: "active" });
    const closed = await call("POST", `/postings/${encodeURIComponent(p.id)}/close`, { reason: "filled" });
    expect(closed).toMatchObject({ status: 200, body: { ok: true, posting: { id: p.id, status: "closed" } } });
    expect((await postings(rowan))[0].status).toBe("closed");
    snap = await loadSnapshot(sql, clock.now(), { app: "peon", city: "nyc" });
    expect(snap.facets.find(f => f.id === `${seat}:openings`)?.tags).toEqual(["peon:openings:0"]);
    expect(snap.facets.filter(f => f.memberId === seat).flatMap(f => f.tags)).toContain("peon:verified");
    // A closed row keeps its headcount, close reason and change time; a staff reopen restores the openings.
    const closedRead = await call("GET", `/postings?managerId=${encodeURIComponent(rowan)}`);
    expect(closedRead.body.postings[0]).toMatchObject({ status: "closed", closedReason: "filled", openings: 2, updatedAt: clock.now() });
    clock.advance(MINUTE);
    const reopened = await call("POST", "/postings", { id: p.id, managerId: rowan });
    expect(reopened.body.posting).toMatchObject({ status: "active", openings: 2, updatedAt: clock.now() });
    expect(reopened.body.posting.closedReason).toBeUndefined();
    snap = await loadSnapshot(sql, clock.now(), { app: "peon", city: "nyc" });
    expect(snap.facets.find(f => f.id === `${seat}:openings`)?.tags).toEqual(["peon:openings:2"]);

    // ---- A direct title answer completes a draft. A new posting command starts its own question count.
    await text(s, clock, ROWAN, "We're hiring a coordinator");
    expect(await last(rowan)).toBe(POSTING_COPY.askPay);
    await text(s, clock, ROWAN, "Title: office coordinator");
    expect(await last(rowan)).toBe(POSTING_COPY.askPay);
    await text(s, clock, ROWAN, "Job posting: $65k-$75k");
    expect(await last(rowan)).toBe(POSTING_COPY.askTitle);
    // An unrelated request while the title question waits is not a title: the draft ends and the turn goes on to normal handling.
    await text(s, clock, ROWAN, "can you find me a cofounder");
    expect(await last(rowan)).not.toMatch(/Here's your job post|cofounder, 1 opening/i);
    await text(s, clock, ROWAN, "Job posting: $65k-$75k");
    expect(await last(rowan)).toBe(POSTING_COPY.askTitle);
    await text(s, clock, ROWAN, "Data analyst");
    expect(await last(rowan)).toBe(POSTING_COPY.askArea);
    await text(s, clock, ROWAN, "Brooklyn");
    expect(await last(rowan)).toBe(POSTING_COPY.askLevel);
    await text(s, clock, ROWAN, "mid-level");
    expect(await last(rowan)).toMatch(/Data analyst, 1 opening, \$65k-\$75k/);
    await text(s, clock, ROWAN, "yes");
    expect(await last(rowan)).toMatch(/^Posted: data analyst\./);

    // ---- Choosing a post keeps the edits, and "data analyst" inside "senior data analyst" is one post.
    await text(s, clock, ROWAN, "Update my job post: 3 openings");
    expect(await last(rowan)).toContain("Which post should I update");
    await text(s, clock, ROWAN, "Senior data analyst");
    expect(await last(rowan)).toMatch(/Senior data analyst, 3 openings, \$90\.5k-\$120\.75k/);

    // ---- spec/postingPolicy.md, "Confirm only the posting shown in the read-back": a yes with a correction gets a new read-back.
    await text(s, clock, ROWAN, "Yes, 4 openings");
    expect(await last(rowan)).toMatch(/Senior data analyst, 4 openings, \$90\.5k-\$120\.75k/);
    const openingsOf = async () => (await call("GET", `/postings?managerId=${encodeURIComponent(rowan)}`)).body.postings.find((x: { id: string }) => x.id === p.id);
    expect((await openingsOf()).openings).toBe(2);
    // ---- spec/postingPolicy.md, "A stale yes never reopens or overwrites a posting that staff changed or closed".
    await call("POST", `/postings/${encodeURIComponent(p.id)}/close`, { reason: "filled" });
    await text(s, clock, ROWAN, "yes");
    expect(await last(rowan)).toBe(POSTING_COPY.dropped);
    expect(await openingsOf()).toMatchObject({ status: "closed", openings: 2 });

    // ---- The short close command still needs a yes before the only open post closes.
    await text(s, clock, ROWAN, "We filled it.");
    expect(await last(rowan)).toBe(POSTING_COPY.readBackClose("data analyst"));
    expect((await postings(rowan)).filter(x => x.status === "active")).toHaveLength(1);
    await text(s, clock, ROWAN, "yes");
    expect((await postings(rowan)).filter(x => x.status === "active")).toHaveLength(0);

    // Early stored close records could have lost their original headcount.
    await sql`update network.facets set tags = array_replace(tags, 'peon:openings:2', 'peon:openings:0')
      where app_id = 'peon' and ${`peon:posting:${p.id}`} = any(tags) and 'peon:openings:2' = any(tags)`;
    expect(await openingsOf()).toMatchObject({ status: "closed", openings: 0 });
    expect(await call("POST", "/postings", { id: p.id, managerId: rowan })).toMatchObject({
      status: 400, body: { ok: false, error: "invalid_openings" },
    });
    expect(await call("POST", "/postings", { id: p.id, managerId: rowan, openings: 2 })).toMatchObject({
      status: 200, body: { ok: true, posting: { status: "active", openings: 2 } },
    });
  }, T);
  test("staff API requires an area for onsite postings but not remote ones", async () => {
    const clock = new SimClock(START);
    const s = service(clock);
    await s.start();
    try {
      await text(s, clock, ROWAN, "peon");
      await text(s, clock, ROWAN, "Rowan, 34");
      const rowan = (await memberId(ROWAN))!;
      const callAs = async (token: string | undefined, method: string, path: string, b?: unknown) => {
        const headers: Record<string, string> = { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(b ? { "content-type": "application/json" } : {}) };
        const res = await s.fetch(new Request(`http://127.0.0.1/apps/peon${path}`, { method, headers, ...(b ? { body: JSON.stringify(b) } : {}) }));
        return { status: res.status, body: await res.json() as any };
      };
      const call = (method: string, path: string, b?: unknown) => callAs("adm-tok", method, path, b);
      expect((await call("POST", `/employers/${encodeURIComponent(rowan)}/verify`, { company: "Acme", note: "called the office" })).body.ok).toBe(true);

      const onsite = await call("POST", "/postings", {
        managerId: rowan, title: "barista", openings: 1,
        payMin: 30, payMax: 35, mode: "onsite",
      });
      expect(onsite).toMatchObject({ status: 400, body: { error: "missing_area" } });

      const role = { managerId: rowan, title: "barista", openings: 1, payMin: 30, payMax: 35, mode: "remote" };
      for (const seniority of [undefined, null, 0, 6, 1.5, "2"]) {
        const result = await call("POST", "/postings", { ...role, seniority });
        expect(result).toMatchObject({ status: 400, body: { error: "invalid_seniority" } });
      }
      const remote = await call("POST", "/postings", { ...role, seniority: 1 });
      expect(remote.status).toBe(200);
      const edit = await call("POST", "/postings", { managerId: rowan, id: remote.body.posting.id, seniority: 1.5 });
      expect(edit).toMatchObject({ status: 400, body: { error: "invalid_seniority" } });
      const saved = await call("GET", "/postings");
      expect(saved.body.postings.filter((job: JobPosting) => job.id === remote.body.posting.id)).toMatchObject([{ id: remote.body.posting.id, seniority: 1 }]);

      const withArea = await call("POST", "/postings", {
        managerId: rowan, title: "barista", seniority: 1, openings: 1,
        payMin: 30, payMax: 35, mode: "onsite", area: "queens",
      });
      expect(withArea.status).toBe(200);
    } finally { await s.close(); }
  }, T);

  test("Marketing sends the supplied job level and shares a city limit with hourly gigs without adding applicant skills", async () => {
    const { createMarketingServer } = await import("../../../apps/marketing/src/server.ts");
    const { MemoryMarketingStore } = await import("../../../apps/marketing/src/store.ts");
    const clock = new SimClock(START);
    const s = service(clock);
    await s.start();
    try {
      const manager = "+12125550177";
      await text(s, clock, manager, "peon");
      await text(s, clock, manager, "Avery, 31");
      const ownerId = (await memberId(manager))!;
      const host = "+12125550170";
      await text(s, clock, host, "ntwrk");
      await text(s, clock, host, "Devin, 31");
      const exchangeOwner = (await memberId(host, "ntwrk"))!;
      const marketing = await createMarketingServer({
        store: new MemoryMarketingStore({ clock, hashKey: "fictional-operator-role-test-key" }),
        clock, hostname: "127.0.0.1", port: 0,
        env: { MARKETING_ENV: "development", NETWORK_SERVICE_URL: "http://127.0.0.1", NETWORK_ADMIN_TOKEN: "adm-tok", NETWORK_OPS_PEON_OWNER_ID: ownerId, NETWORK_OPS_EXCHANGE_MEMBER_ID: exchangeOwner },
        discoveryFetch: (input, init) => s.fetch(new Request(input, init)),
      });
      try {
        const submit = async (role: Record<string, unknown>, path = "peon-role") => {
          const response = await fetch(`${marketing.url}/api/dogfood/${path}`, {
            method: "POST", headers: { Authorization: `Bearer ${marketing.token}`, "Content-Type": "application/json" },
            body: JSON.stringify({ city: "nyc", role: "event_host", neighborhood: "Brooklyn", ...role }),
          });
          return { status: response.status, result: await response.json() };
        };
        expect((await submit({ kind: "job" })).status).toBe(400);
        expect(await postings(ownerId)).toHaveLength(0);
        const job = await submit({ kind: "job", seniority: 2 });
        const gig = await submit({ hourlyRateUsd: 40 });
        expect.soft(job).toMatchObject({ status: 201, result: { core: { data: { posting: { managerId: ownerId, seniority: 2 } } } } });
        expect(gig).toMatchObject({ status: 201, result: { plan: { totalBudgetCents: 12000 }, core: { data: { gig: { ownerId, rateUnit: "hourly", rateMinCents: 4000, rateMaxCents: 4000 } } } } });
        expect.soft(job).toMatchObject({ result: { core: { data: { posting: { must: [{ skill: "event_host", level: 2 }] } } } } });
        expect.soft(gig).toMatchObject({ result: { core: { data: { gig: { skills: ["event_host"] } } } } });
        const [first] = await postings(ownerId);
        const finalSlot = await Promise.all([
          submit({ kind: "job", seniority: 3, existingActiveOpsTasksInCity: 0 }),
          submit({ existingActiveOpsTasksInCity: 0 }),
        ]);
        expect.soft(finalSlot.map(r => r.status).sort()).toEqual([201, 409]);
        expect.soft(finalSlot.find(r => r.status === 409)?.result).toMatchObject({ blocked: true, reason: "ops_city_cap_reached", plan: { allowed: false } });
        const refused = await sql`select ok, detail->>'phase' as phase from network.staff_audit
          where app_id='peon' and target_id=${ownerId} and detail->>'reason'='ops_city_cap_reached'`;
        expect.soft([...refused]).toEqual([{ ok: false, phase: "result" }]);
        expect.soft((await submit({ city: "chicago", neighborhood: "Wicker Park" })).status).toBe(201);
        expect.soft((await submit({ city: "chicago", neighborhood: "Brooklyn" })).status).toBe(400);
        const admin = async (path: string, body: Record<string, unknown>) => s.fetch(new Request(`http://127.0.0.1/apps/peon${path}`, {
          method: "POST", headers: { authorization: "Bearer adm-tok", "content-type": "application/json" }, body: JSON.stringify(body),
        }));
        expect((await admin("/postings", { managerId: ownerId, title: "Barista", seniority: 1, payMin: 35, payMax: 45, mode: "onsite", area: "Brooklyn" })).status).toBe(200);
        expect((await admin("/postings", { managerId: ownerId, id: first.id, openings: 2 })).status).toBe(200);
        expect.soft((await submit({})).status).toBe(409);
        expect((await admin(`/postings/${first.id}/close`, { reason: "filled" })).status).toBe(200);
        expect((await submit({})).status).toBe(201);
        expect.soft((await submit({})).status).toBe(409);
        expect((await admin("/postings", { managerId: ownerId, id: first.id })).status).toBe(409);
        clock.advance(14 * DAY);
        expect((await submit({})).status).toBe(201);
        const markers = await sql`select privacy_scope from network.facets where app_id='peon' and member_id=${ownerId}
          and 'peon:official_role_city:nyc'=any(tags)`;
        expect(markers).toHaveLength(5);
        expect(markers.every(row => row.privacy_scope === "agent_private")).toBe(true);
        const leaks = await sql`select id from network.facets where app_id='peon' and member_id=${ownerId}
          and 'peon:must:official_network_role:2'=any(tags)`;
        expect(leaks).toHaveLength(0);
        expect.soft((await submit({ hourlyRateUsd: 15 })).status).toBe(400);
        expect.soft((await submit({ hourlyRateUsd: 130 })).status).toBe(400);
        expect.soft((await submit({ shiftHours: 10 })).status).toBe(400);
        expect.soft((await submit({ shiftHours: 1.5, hourlyRateUsd: 35.50 }))).toMatchObject({ status: 201, result: { plan: { totalBudgetCents: 5325 }, core: { data: { gig: { rateMinCents: 3550, rateMaxCents: 3550 } } } } });
        const exchange = () => submit({ kind: "cohost_dinner", existingActiveOpsTasksInCity: 0 }, "exchange-task");
        for (let i = 0; i < 3; i++) expect((await exchange()).status).toBe(201);
        expect(await exchange()).toMatchObject({ status: 409, result: { blocked: true, reason: "ops_city_cap_reached", plan: { allowed: false } } });
      } finally { await marketing.stop(); }
    } finally { await s.close(); }
  }, T);

  test("a staff save keeps the market of the posting's worksite", async () => {
    const clock = new SimClock(START);
    const s = service(clock);
    await s.start();
    try {
      const manager = "+12125550174";
      await text(s, clock, manager, "peon");
      await text(s, clock, manager, "Lena, 41");
      const id = (await memberId(manager))!;
      const call = async (method: string, path: string, b: unknown) => {
        const res = await s.fetch(new Request(`http://127.0.0.1/apps/peon${path}`, { method, headers: { authorization: "Bearer adm-tok", "content-type": "application/json" }, body: JSON.stringify(b) }));
        return { status: res.status, body: await res.json() as any };
      };
      const marketTags = async (postingId: string) => (await sql`select tags from network.facets where app_id='peon' and member_id=${id} and ${`peon:posting:${postingId}`} = any(tags)`)
        .flatMap(row => row.tags as string[]).filter(tag => tag.startsWith("peon:market:"));
      await text(s, clock, manager, "We're hiring a line cook, level 2, 1 opening, $40k-$50k, onsite in Wicker Park");
      await text(s, clock, manager, "yes");
      const [job] = await postings(id);
      expect(await marketTags(job.id)).toEqual(["peon:market:chicago"]);
      const edited = await call("POST", "/postings", { id: job.id, managerId: id, payMax: 55 });
      expect(edited).toMatchObject({ status: 200, body: { posting: { payMax: 55, area: "wicker_park", city: "chicago" } } });
      expect(await marketTags(job.id)).toEqual(["peon:market:chicago"]);
      const created = await call("POST", "/postings", { managerId: id, title: "server", seniority: 1, openings: 1, payMin: 35, payMax: 40, mode: "onsite", area: "brickell" });
      expect(created).toMatchObject({ status: 200, body: { posting: { area: "brickell", city: "miami" } } });
      expect(await marketTags(created.body.posting.id)).toEqual(["peon:market:miami"]);
      const movedSf = await call("POST", "/postings", { id: job.id, managerId: id, area: "soma_yerba_buena" });
      expect(movedSf).toMatchObject({ status: 200, body: { posting: { area: "soma_yerba_buena", city: "sf" } } });
      expect(await marketTags(job.id)).toEqual(["peon:market:sf"]);
      const movedNyc = await call("POST", "/postings", { id: job.id, managerId: id, area: "flatiron_union_square" });
      expect(movedNyc).toMatchObject({ status: 200, body: { posting: { area: "flatiron_union_square", city: "nyc" } } });
      expect(await marketTags(job.id)).toEqual(["peon:market:nyc"]);
      const hyphen = await call("POST", "/postings", { managerId: id, title: "host", seniority: 1, openings: 1, payMin: 35, payMax: 40, mode: "onsite", area: "wicker-park" });
      expect(hyphen).toMatchObject({ status: 200, body: { posting: { area: "wicker_park", city: "chicago" } } });
      expect(await marketTags(hyphen.body.posting.id)).toEqual(["peon:market:chicago"]);
    } finally { await s.close(); }
  }, T);

  test("a head count before the job title is read back and saved as the openings", async () => {
    const clock = new SimClock(START);
    const s = service(clock);
    await s.start();
    try {
      const manager = "+12125550175";
      await text(s, clock, manager, "peon");
      await text(s, clock, manager, "Nora, 38");
      const id = (await memberId(manager))!;
      await text(s, clock, manager, "We're hiring 3 baristas, level 1, $30k-$35k, onsite in Queens");
      expect(await last(id)).toMatch(/^Here's your job post: Baristas, 3 openings, \$30k-\$35k a year, onsite in Queens\./);
      await text(s, clock, manager, "yes");
      const [job] = await postings(id);
      expect(job).toMatchObject({ status: "active", objective: "Hire: baristas" });
      const tags = (await sql`select tags from network.facets where app_id='peon' and member_id=${id} and ${`peon:posting:${job.id}`} = any(tags)`).flatMap(row => row.tags as string[]);
      expect(tags).toContain("peon:openings:3");
      await text(s, clock, manager, "We're hiring 60 cashiers, level 1, $30k-$35k, onsite in Queens");
      expect(await last(id)).toBe(POSTING_COPY.askOpenings);
      await text(s, clock, manager, "two");
      expect(await last(id)).toMatch(/^Here's your job post: Cashiers, 2 openings, \$30k-\$35k a year, onsite in Queens\./);
      expect(await postings(id)).toHaveLength(1);
    } finally { await s.close(); }
  }, T);

  test("a worksite named Mid-Wilshire or Mid-Beach does not set the role level", async () => {
    const clock = new SimClock(START);
    const s = service(clock);
    await s.start();
    try {
      const manager = "+12125550176";
      await text(s, clock, manager, "peon");
      await text(s, clock, manager, "Nora, 38");
      const id = (await memberId(manager))!;
      const roleTags = async (objective: string) => {
        const job = (await postings(id)).find(p => p.objective === objective)!;
        return (await sql`select tags from network.facets where app_id='peon' and member_id=${id} and ${`peon:posting:${job.id}`} = any(tags)`).flatMap(row => row.tags as string[]);
      };
      const level = (tags: string[]) => tags.filter(t => t.startsWith("peon:seniority:"));

      await text(s, clock, manager, "We're hiring a senior data analyst, $120k-$150k, onsite in Mid-Wilshire");
      expect(await last(id)).toMatch(/^Here's your job post: Senior data analyst, 1 opening, \$120k-\$150k a year, onsite in Mid wilshire\./);
      await text(s, clock, manager, "yes");
      const senior = await roleTags("Hire: senior data analyst");
      expect(senior).toContain("peon:area:mid_wilshire");
      expect(level(senior)).toEqual(["peon:seniority:3"]);

      await text(s, clock, manager, "We're hiring a principal engineer, $220k-$260k");
      expect(await last(id)).toBe(POSTING_COPY.askArea);
      await text(s, clock, manager, "Mid Beach");
      expect(await last(id)).toMatch(/^Here's your job post: Principal engineer, 1 opening, \$220k-\$260k a year, onsite in Mid beach\./);
      await text(s, clock, manager, "yes");
      const principal = await roleTags("Hire: principal engineer");
      expect(principal).toContain("peon:area:mid_beach");
      expect(level(principal)).toEqual(["peon:seniority:5"]);

      const lineCook = "We're hiring a line cook, $40k-$50k, hybrid in mid-beach";
      expect(parsePosting(lineCook).seniority).toBeUndefined();
      await text(s, clock, manager, lineCook);
      expect(await last(id)).toBe(POSTING_COPY.askLevel);
      await text(s, clock, manager, "yes");
      expect(await last(id)).toBe(POSTING_COPY.askLevel);
      expect((await postings(id)).some(p => p.objective === "Hire: line cook")).toBe(false);
      await text(s, clock, manager, "2");
      expect(await last(id)).toMatch(/Line cook.*mid-level.*Reply yes/);
      await text(s, clock, manager, "yes");
      const cook = await roleTags("Hire: line cook");
      expect(cook).toContain("peon:area:mid_beach");
      expect(level(cook)).toEqual(["peon:seniority:2"]);

      await text(s, clock, manager, "We're hiring a mid-level designer, $80k-$90k, onsite in Mid-Wilshire");
      await text(s, clock, manager, "yes");
      expect(level(await roleTags("Hire: mid-level designer"))).toEqual(["peon:seniority:2"]);
    } finally { await s.close(); }
  }, T);

  test("staff gig routes go through applyGigPosting, enforce adults-only, update gig seat, and reject reopening closed gigs", async () => {
    const clock = new SimClock(START);
    const s = service(clock);
    await s.start();
    try {
      await text(s, clock, ROWAN, "peon");
      await text(s, clock, ROWAN, "Rowan, 34");
      const rowan = (await memberId(ROWAN))!;
      await text(s, clock, KAI, "peon");
      await text(s, clock, KAI, "Kai, 16");
      const kai = (await memberId(KAI))!;

      const call = async (method: string, path: string, b?: unknown) => {
        const res = await s.fetch(new Request(`http://127.0.0.1/apps/peon${path}`, {
          method,
          headers: { authorization: "Bearer adm-tok", ...(b ? { "content-type": "application/json" } : {}) },
          ...(b ? { body: JSON.stringify(b) } : {}),
        }));
        return { status: res.status, body: await res.json() as any };
      };

      const minorGig = await call("POST", "/gigs", {
        ownerId: kai,
        title: "Event photography",
        category: "photography",
        rateUnit: "fixed",
        rateMinCents: 25000,
        rateMaxCents: 35000,
        mode: "onsite",
        area: "queens",
      });
      expect(minorGig).toMatchObject({ status: 409, body: { ok: false, reason: "adults_only" } });

      const created = await call("POST", "/gigs", {
        ownerId: rowan,
        title: "Landing page audit",
        category: "dev_design",
        rateUnit: "fixed",
        rateMinCents: 50000,
        rateMaxCents: 75000,
        mode: "remote",
        skills: ["typescript", "ux"],
      });
      expect(created).toMatchObject({ status: 200, body: { ok: true, gig: { ownerId: rowan, status: "active" } } });
      const gigId = created.body.gig.id as string;
      const gigSeat = `gig:${gigId}`;

      const raised = await call("POST", "/gigs", { id: gigId, ownerId: rowan, rateMinCents: 60000 });
      expect(raised).toMatchObject({ status: 200, body: { ok: true, gig: { rateMinCents: 60000, rateMaxCents: 75000 } } });

      let snap = await loadSnapshot(sql, clock.now(), { app: "peon", city: "nyc" });
      expect(snap.members.some(m => m.id === gigSeat)).toBe(true);
      expect(snap.facets.find(f => f.id === `${gigSeat}:openings`)?.tags).toEqual(["peon:openings:1"]);

      const closed = await call("POST", `/gigs/${encodeURIComponent(gigId)}/close`, { reason: "filled" });
      expect(closed).toMatchObject({ status: 200, body: { ok: true, gig: { id: gigId, status: "closed", closedReason: "filled" } } });

      snap = await loadSnapshot(sql, clock.now(), { app: "peon", city: "nyc" });
      expect(snap.facets.find(f => f.id === `${gigSeat}:openings`)?.tags).toEqual(["peon:openings:0"]);

      const reopen = await call("POST", "/gigs", { id: gigId, ownerId: rowan, title: "Landing page audit" });
      expect(reopen).toMatchObject({ status: 409, body: { ok: false, reason: "gig_closed" } });
    } finally { await s.close(); }
  }, T);

  test("a gig worker's yes shows the poster the gig, formats business tags, and enforces projected phone verification", async () => {
    const clock = new SimClock(START);
    const s = service(clock);
    await s.start();
    try {
      const posterPhone = "+12125550178", workerPhone = "+12125550179";
      for (const [phone, name] of [[posterPhone, "Pat, 34"], [workerPhone, "Wren, 29"]] as const) {
        await text(s, clock, phone, "peon");
        await text(s, clock, phone, name);
        await text(s, clock, phone, "Work, mostly.");
        await text(s, clock, phone, "Weekday evenings.");
        await text(s, clock, phone, "One-on-one is good.");
      }
      const poster = (await memberId(posterPhone))!;
      const worker = (await memberId(workerPhone))!;
      const call = async (method: string, path: string, b?: unknown) => {
        const res = await s.fetch(new Request(`http://127.0.0.1/apps/peon${path}`, {
          method,
          headers: { authorization: "Bearer adm-tok", ...(b ? { "content-type": "application/json" } : {}) },
          ...(b ? { body: JSON.stringify(b) } : {}),
        }));
        return { status: res.status, body: await res.json() as any };
      };

      const now = clock.now();
      const created = await call("POST", "/gigs", {
        ownerId: poster,
        title: "Event photography in Brooklyn",
        category: "photography",
        rateUnit: "hourly",
        rateMinCents: 6000,
        rateMaxCents: 8000,
        mode: "onsite",
        area: "brooklyn",
        skills: ["event_photo"],
        windowStart: now + 2 * DAY,
        windowEnd: now + 5 * DAY,
        turnaround: "this_week",
      });
      expect(created).toMatchObject({ status: 200, body: { ok: true } });
      const gigId = created.body.gig.id as string;
      const gigSeat = `gig:${gigId}`;

      const [draftReply] = await turn(s, clock, workerPhone, "PEON GIG SEARCH photography; rate $50/hr; mode onsite; areas brooklyn; skills event_photo");
      const confirm = draftReply!.match(/CONFIRM PEON GIG SEARCH gig_[a-p]{16}/)![0];
      expect(await turn(s, clock, workerPhone, confirm)).toEqual(["I saved your Peon gig search. I'll ask you before any introduction."]);

      const snap = await loadSnapshot(sql, clock.now(), { app: "peon", city: "nyc" });
      const unverifiedSnap = businessSeats({
        ...snap,
        members: snap.members.filter(m => m.id !== gigSeat),
        intents: snap.intents.map(i => i.id === gigId ? { ...i, memberId: poster } : i),
        facets: [
          ...snap.facets.filter(f => f.memberId !== gigSeat),
          ...snap.facets.filter(f => f.memberId === gigSeat && f.id !== `${gigSeat}:openings`).map(f => ({ ...f, memberId: poster })),
          {
            id: `${poster}-phone-unverified`,
            memberId: poster,
            kind: "fact",
            value: "Phone unverified",
            tags: ["peon:gig_phone_unverified"],
            scope: "agent_private",
            provenance: "said",
            confidence: 1,
            source: "chat",
          },
        ],
      });
      expect(readHireEvidence(unverifiedSnap, { id: gigSeat, manager: poster }, worker, clock.now(), true).verified).toBe(false);

      const businessTaggedSnap = {
        ...snap,
        facets: snap.facets.map(f => f.memberId === gigSeat
          ? { ...f, tags: f.tags.map(t => t.replace(/^peon:(gig_rate|area|mode):/, "business:$1:")) }
          : f),
      };
      const hooks = businessHooks();
      const bizWorkerCopy = hooks.probe!(
        { id: "biz-probe", participants: [poster, worker], seat: { id: gigSeat, manager: poster, title: "Event photography in Brooklyn" } } as any,
        worker,
        { input: () => businessTaggedSnap as any } as any,
      );
      expect(bizWorkerCopy).toContain("Event photography in Brooklyn");
      expect(bizWorkerCopy).toContain("$60-$80/hr");
      expect(bizWorkerCopy).toContain("brooklyn");

      expect((await call("POST", "/matching", { on: true })).status).toBe(200);
      const runtime = s.runtimeFor("peon")!;
      let reviewItem: any;
      for (let i = 0; i < 72 && !reviewItem; i++) {
        clock.advance(HOUR);
        await runtime.tick();
        const queue = await runtime.readState(n => n.reviewQueue());
        reviewItem = queue.find(q => q.proposal.participants.includes(poster) && q.proposal.participants.includes(worker));
      }
      expect(reviewItem).toBeDefined();
      const approved = await s.fetch(new Request(`http://127.0.0.1/apps/peon/review/${encodeURIComponent(reviewItem.oppId)}`, {
        method: "POST",
        headers: { authorization: "Bearer rev-tok", "content-type": "application/json" },
        body: JSON.stringify({ decision: "approve", revision: reviewItem.revision }),
      }));
      expect(approved.status).toBe(200);

      for (let i = 0; i < 48; i++) {
        clock.advance(HOUR);
        await runtime.tick();
        await runtime.deliver();
        if ((await last(worker)).includes("Event photography in Brooklyn")) break;
      }
      const workerProbe = await last(worker);
      expect(workerProbe).toContain("Event photography in Brooklyn");
      expect(workerProbe).toContain("$60-$80/hr");
      expect(workerProbe).not.toContain("hourly 6000-8000");

      await text(s, clock, workerPhone, "yes");
      for (let i = 0; i < 48; i++) {
        clock.advance(HOUR);
        await runtime.tick();
        await runtime.deliver();
        if ((await last(poster)).includes("Event photography in Brooklyn")) break;
      }
      const posterProbe = await last(poster);
      expect(posterProbe).toContain("Event photography in Brooklyn");
      expect(posterProbe).toContain("event photo");
      expect(posterProbe).not.toContain("[object Object]");
      expect(posterProbe).not.toContain("a role gig");
    } finally { await s.close(); }
  }, T);
});

describe("peon postings: bare hiring intake (Mini)", () => {
  test("a bare hiring text with title, pay range and level posts on yes while non-posts stay unhandled", async () => {
    const saved: JobPosting[] = [];
    const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30, area: "Greenpoint", interests: ["climbing"], skills: ["sql"] }], {
      plans: false, hooks: { postings: true }, onPosting: p => { saved.push(p); },
    });
    await w.onboard("mgr");
    const lastOut = () => w.to("mgr").at(-1)?.body ?? "";

    for (const nonPost of [
      "Hiring a data analyst is expensive",
      "Hiring is hard these days",
      "Are you hiring a data analyst?",
      "My friend is hiring a data analyst, $90k-$120k",
      "hiring freeze, salaries $90k-$120k",
      "Hiring freezes suck, but a data analyst, $90k-$120k",
      "Hiring managers pay $90k-$120k for this role",
      "Hiring a data analyst, $90k-$120k?",
      "Hiring a data analyst is expensive, $90k-$120k",
      "Hiring 2 baristas, $18-$22/hr",
    ]) {
      expect(isPostingCommand(nonPost), nonPost).toBe(false);
      expect(readPostingText(nonPost, { postings: [], newId: "job-new", storedPosting: () => undefined }), nonPost).toBeUndefined();
    }

    for (const valid of [
      "Hiring a data analyst, 2 openings, $90k-$120k, remote",
      "Hiring 2 data analysts, $90k-$120k, remote",
      "Hiring a data analyst role, $90k-$120k, remote",
      "Hiring a data analyst in Brooklyn, $90k-$120k",
      "Hiring a senior data analyst: $90k-$120k, remote",
      "Hiring a data analyst, $90k-$120k, remote. Questions? DM me",
    ]) {
      expect(isPostingCommand(valid), valid).toBe(true);
      const ctx = { postings: [], newId: "job-new", storedPosting: () => undefined };
      const step = readPostingText(valid, ctx);
      if (valid.includes("senior")) expect(step?.ready, valid).toBe(true);
      else {
        expect(step?.text, valid).toBe(POSTING_COPY.askLevel);
        expect(readPostingText("level 2", { ...ctx, draft: step?.draft })?.ready, valid).toBe(true);
      }
    }

    await w.say("mgr", "Hiring a data analyst role, 2 openings, $90k-$120k, remote");
    expect(lastOut()).toBe(POSTING_COPY.askLevel);
    await w.say("mgr", "mid-level");
    expect(lastOut()).toMatch(/Reply yes to post it/);
    await w.say("mgr", "yes");
    expect(saved.at(-1)).toMatchObject({ title: "data analyst", openings: 2, payMin: 90, payMax: 120, mode: "remote", status: "active" });
  });

  test("a leading please still reads a job posting command", () => {
    for (const valid of [
      "please post a job for a barista",
      "please, post a job for a barista",
      "please post a job",
      "please post a new job for a barista $25/hr",
      "please, we're hiring a barista $20/hr",
      "please I want to hire a barista",
      "please, close my data analyst posting",
      "please create a new job",
      "create a job for a barista",
      "I want to create a job for a barista",
      "I'd like to create a new job",
      "please cancel my data analyst posting",
      "delete my data analyst posting",
    ]) {
      expect(isPostingCommand(valid), valid).toBe(true);
    }
    for (const nonPost of [
      "please hiring a barista",
      "please, are you hiring a data analyst?",
      "pleasepost a job",
      "how do I create a new job",
      "I don't want to create a new job",
      "I want to create a new job?",
      "create a job?",
      "create a new job?",
      "post a job?",
      "post a new job?",
      "please create a new job?",
      "create a job for a barista?",
      "delete my data analyst posting?",
      "cancel my data analyst post?",
      "We're hiring?",
      "I'm hiring?",
      "We are hiring?",
      "Now hiring?",
      "I want to hire a photographer?",
      "I need to hire a mover?",
      "I am looking to hire a bartender?",
      "Looking to hire a tutor?",
      "New job post?",
      "Job posting: data analyst?",
      "Hiring: data analyst?",
    ]) {
      expect(isPostingCommand(nonPost), nonPost).toBe(false);
    }
  });

  test("change and edit update a job posting while non-job posts and idioms stay unhandled", () => {
    const stored: JobPosting = {
      id: "job-1", managerId: "mgr", title: "data analyst", family: "data_analyst", seniority: 2,
      openings: 2, payMin: 90, payMax: 120, mode: "hybrid", area: "brooklyn",
      must: [{ skill: "sql", level: 2 }], nice: [], status: "active", createdAt: 1, updatedAt: 1,
    };
    const postDoc: JobPosting = {
      id: "job-2", managerId: "mgr", title: "post-doc", family: "research", seniority: 2,
      openings: 1, payMin: 70, payMax: 80, mode: "onsite", area: "manhattan",
      must: [], nice: [], status: "active", createdAt: 1, updatedAt: 1,
    };
    const ctx = {
      postings: [{ id: "job-1", seat: "seat-1", title: "data analyst", active: true, openings: 2 }],
      newId: "job-new",
      storedPosting: (id: string) => (id === "job-1" ? stored : id === "job-2" ? postDoc : undefined),
    };
    const cases: [string, Record<string, unknown>][] = [
      ["Update my job post: $100k-$130k", { payMin: 100, payMax: 130 }],
      ["Update my job post: 3 openings", { openings: 3 }],
      ["Update my job post", { payMin: 90, payMax: 120, openings: 2 }],
      ["Update my data analyst posting to $100k-$130k", { payMin: 100, payMax: 130 }],
      ["Update my data analyst posting—now remote", { mode: "remote" }],
      ["Update my data analyst posting — now remote", { mode: "remote" }],
      ["Change the pay on my data analyst posting to $100k-$130k", { payMin: 100, payMax: 130 }],
      ["Change my data analyst posting's pay to $100k-$130k", { payMin: 100, payMax: 130 }],
      ["Change the salary on my data analyst posting to $100k-$130k", { payMin: 100, payMax: 130 }],
      ["Edit my data analyst posting: $100k-$130k", { payMin: 100, payMax: 130 }],
    ];
    for (const [body, fields] of cases) {
      const step = readPostingText(body, ctx);
      expect(step?.ready, body).toBe(true);
      expect(step?.draft, body).toMatchObject({ id: "job-1", title: "data analyst", ...fields });
      expect(step?.text, body).toBe(POSTING_COPY.readBack(step!.draft!));
    }

    const postDocStep = readPostingText("change the pay on my post-doc role to $80k-$90k", {
      postings: [{ id: "job-2", seat: "seat-2", title: "post-doc", active: true, openings: 1 }],
      newId: "job-new",
      storedPosting: (id: string) => (id === "job-2" ? postDoc : undefined),
    });
    expect(postDocStep?.ready).toBe(true);
    expect(postDocStep?.draft).toMatchObject({ id: "job-2", title: "post-doc", payMin: 80, payMax: 90 });

    const singleSalary = readPostingText("Change the salary on my data analyst posting to $100k", ctx);
    expect(singleSalary?.ready).toBe(false);
    expect(singleSalary?.text).toBe(POSTING_COPY.askPay);

    for (const ignored of [
      "don't update my data analyst posting",
      "can you update my data analyst posting?",
      "should I update my data analyst posting to remote?",
      "change my mind about the data analyst posting",
      "change our minds about the data analyst posting",
      "change the subject of my data analyst posting",
      "change my opinion about the data analyst posting",
      "change my job, I hate it",
      "change my post-work plans",
      "change my job",
      "edit my post",
      "edit my blog post, thanks",
      "edit my instagram post: new photo",
      "change my social media post to public",
      "change my career role to design",
    ]) {
      expect(readPostingText(ignored, ctx), ignored).toBeUndefined();
      expect(readPostingText(ignored, { ...ctx, postings: [] }), ignored).toBeUndefined();
    }
  });
});
