// spec/careerGig.md, "A gig window ends more than two hours in the future and spans at most fourteen days"
// A gig worker's yes that arrives after the gig window has ended must not send the poster an introduction
// for that gig. NetworkService on Postgres in a database of its own; dry-run sends; fictional numbers
// (+1 212 555 01xx). Nothing is sent.
import { findExecutable } from "../../core/src/runtime/process.ts";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { existsSync } from "node:fs";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { HOUR, MINUTE, SimClock } from "@thenetwork/core";
import { signBlooioPayload } from "../../blooio/src/blooio/webhook.ts";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { cloneTestDb, DEV_PG_PORT } from "../../db/dev-pg.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService, WEBHOOK_PATH } from "../service/service.ts";
import { START } from "./mini.ts";

const T = 300_000;
const pgAvailable = ["16", "17", "18"].some(v => existsSync(`/opt/homebrew/opt/postgresql@${v}/bin/pg_ctl`)) || !!findExecutable("pg_ctl");
const USER = process.env.USER ?? "postgres";
const DBS = [`network_gig_window_ended_a_${process.pid}`, `network_gig_window_ended_b_${process.pid}`];
const ADMIN_URL = `postgres://${USER}@localhost:${DEV_PG_PORT}/postgres`;
const dbUrl = (db: string) => `postgres://${USER}@localhost:${DEV_PG_PORT}/${db}`;
async function admin(q: string) { const sql = new SQL({ url: ADMIN_URL, max: 1 }); try { await sql.unsafe("set lock_timeout = '5s'"); await sql.unsafe(q); } finally { await sql.close(); } }

const SECRET = "whsec_gig_window_ended";
const TURN_SECRET = "gig-window-ended-signed-turn-fixture";
const TITLE = "Event photography in Brooklyn";

let sql: SQL;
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
const memberId = async (e164: string) =>
  ((await sql`select m.id from network.members m join platform.phone_identities ph on ph.person_id = m.person_id where m.app_id = 'career' and ph.e164 = ${e164}`)[0] as { id: string } | undefined)?.id;
const outbound = async (id: string) =>
  ((await sql`select body from network.messages where app_id = 'career' and member_id = ${id} and direction = 'outbound' order by ts, id`) as { body: string }[]).map(r => r.body);

function service(clock: SimClock, db: string) {
  return new NetworkService({
    url: dbUrl(db), clock, instance: db, log: () => {}, env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: TURN_SECRET }, networks: [{ id: "ntwrk:nyc" }, { id: "career:nyc" }],
    tokens: "admin:adm-tok,reviewer:rev-tok", webhookSecret: SECRET, network: { seed: 1 }, photoStorage: null, notify: false,
    adapter: () => new DryRunAdapter(() => {}),
  });
}

async function scenario(db: string, posterPhone: string, workerPhone: string, answerAfterWindowEnds: boolean) {
  const clock = new SimClock(START);
  sql = new SQL({ url: dbUrl(db), max: 2 });
  const s = service(clock, db);
  await s.start();
  try {
    for (const [phone, name] of [[posterPhone, "Pat, 34"], [workerPhone, "Wren, 29"]] as const) {
      await text(s, clock, phone, "career");
      await text(s, clock, phone, name);
      await text(s, clock, phone, "Work, mostly.");
      await text(s, clock, phone, "Weekday evenings.");
      await text(s, clock, phone, "One-on-one is good.");
    }
    const poster = (await memberId(posterPhone))!;
    const worker = (await memberId(workerPhone))!;
    const call = async (method: string, path: string, b?: unknown) => {
      const res = await s.fetch(new Request(`http://127.0.0.1/apps/career${path}`, {
        method,
        headers: { authorization: "Bearer adm-tok", ...(b ? { "content-type": "application/json" } : {}) },
        ...(b ? { body: JSON.stringify(b) } : {}),
      }));
      return { status: res.status, body: await res.json() as any };
    };

    const windowStart = clock.now() + 24 * HOUR;
    const windowEnd = windowStart + 3 * HOUR;
    const created = await call("POST", "/gigs", {
      ownerId: poster, title: TITLE, category: "photography", rateUnit: "hourly", rateMinCents: 6000, rateMaxCents: 8000,
      mode: "onsite", area: "brooklyn", skills: ["event_photo"], windowStart, windowEnd, turnaround: "this_week",
    });
    expect(created).toMatchObject({ status: 200, body: { ok: true } });

    const [draftReply] = await turn(s, clock, workerPhone, "CAREER GIG SEARCH photography; rate $50/hr; mode onsite; areas brooklyn; skills event_photo");
    const confirm = draftReply!.match(/CONFIRM CAREER GIG SEARCH gig_[a-p]{16}/)![0];
    expect(await turn(s, clock, workerPhone, confirm)).toEqual(["I saved your Career gig search. I'll ask you before any introduction."]);

    expect((await call("POST", "/matching", { on: true })).status).toBe(200);
    const runtime = s.runtimeFor("career")!;
    let reviewItem: any;
    for (let i = 0; i < 24 && !reviewItem; i++) {
      clock.advance(HOUR);
      await runtime.tick();
      reviewItem = (await runtime.readState(n => n.reviewQueue())).find(q => q.proposal.participants.includes(poster) && q.proposal.participants.includes(worker));
    }
    expect(reviewItem).toBeDefined();
    const approved = await s.fetch(new Request(`http://127.0.0.1/apps/career/review/${encodeURIComponent(reviewItem.oppId)}`, {
      method: "POST",
      headers: { authorization: "Bearer rev-tok", "content-type": "application/json" },
      body: JSON.stringify({ decision: "approve", revision: reviewItem.revision }),
    }));
    expect(approved.status).toBe(200);

    for (let i = 0; i < 12 && !(await outbound(worker)).some(b => b.includes(TITLE)); i++) {
      clock.advance(HOUR);
      await runtime.tick();
      await runtime.deliver();
    }
    expect((await outbound(worker)).some(b => b.includes(TITLE))).toBe(true);
    expect(clock.now()).toBeLessThan(windowStart);

    if (answerAfterWindowEnds) {
      clock.set(windowEnd + HOUR);
      await runtime.tick();
      await runtime.deliver();
    }
    const posterBefore = (await outbound(poster)).length;
    await text(s, clock, workerPhone, "yes");
    for (let i = 0; i < 12; i++) {
      clock.advance(HOUR);
      await runtime.tick();
      await runtime.deliver();
    }
    const posterAfter = (await outbound(poster)).slice(posterBefore);
    return { posterGotGig: posterAfter.some(b => b.includes(TITLE)), posterAfter, workerTexts: await outbound(worker) };
  } finally { await s.close(); await sql.close(); }
}

describe.skipIf(!pgAvailable)("a gig worker's yes after the gig window ended (NetworkService, Postgres)", () => {
  beforeAll(async () => {
    for (const db of DBS) await cloneTestDb(db);
  }, T);
  afterAll(async () => {
    for (const db of DBS) await admin(`drop database if exists ${db} with (force)`).catch(() => {});
  });

  test("a yes after the window ended does not introduce the poster to a finished gig", async () => {
    const r = await scenario(DBS[0]!, "+12125550181", "+12125550182", true);
    expect(r.posterAfter).toEqual([]);
    expect(r.posterGotGig).toBe(false);
    expect(r.workerTexts.at(-1)).toBe("That invitation has closed, so I didn't share anything about you. I'll keep an eye out for another.");
  }, T);

  test("control: a yes before the window starts still introduces the poster", async () => {
    const r = await scenario(DBS[1]!, "+12125550183", "+12125550184", false);
    expect(r.posterGotGig).toBe(true);
  }, T);
});
