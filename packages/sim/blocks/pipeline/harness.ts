// The message-pipeline world (mvp-plan "Still missing in sim"): the real NetworkService on a throwaway
// Postgres database on the dev cluster (:54339), a signed Blooio webhook in, the persisted queue
// (platform.outbound) and the Blooio adapter out to a fake provider that records every request, on a
// simulated clock. Nothing leaves the machine: the fake has kind "sim", the only provider kind the
// adapter accepts a live gate for; the real live flags are never set. Phones are +1 212 555 01xx.
import { findExecutable } from "../../../core/src/runtime/process.ts";
import { existsSync } from "node:fs";
import { SQL } from "../../../core/src/runtime/postgres.ts";
import { MINUTE, SimClock } from "../../../core/src/index.ts";
import { signBlooioPayload } from "../../../blooio/src/blooio/webhook.ts";
import { ChannelSendError, type ChannelAdapter, type SendReceipt, type SendRequest } from "../../../blooio/src/types.ts";
import { BlooioAdapter } from "../../../network/service/channel.ts";
import { NetworkService, WEBHOOK_PATH } from "../../../network/service/service.ts";
import { simulatedRelayClassifier } from "../../../engine/src/relay.ts";
import { holdEveryItem } from "../../../engine/src/reviewJudge.ts";
import { DEV_PG_PORT, devPgUp } from "../../../db/dev-pg.ts";
import { migrate } from "../../../db/migrate.ts";

/** 2026-10-05 13:00 New York (a Monday afternoon: every send window is open). */
export const START = Date.UTC(2026, 9, 5, 17);
export const LINE = "+12125550100";
export const SECRET = "whsec_pipeline_sim";
export const SAFETY = "sim-safety-token-0000000000000000";
export const TOKENS = `admin:sim-admin-token-000000000000000000,reviewer:sim-review-token-00000000000000000,safety:${SAFETY},analyst:sim-analyst-token-000000000000000`;
export const REVIEWER = "sim-review-token-00000000000000000";
export const ADMIN = "sim-admin-token-000000000000000000";
/** The signed Shared turn / relay wire (core svc-auth): 32+ characters, different from every staff token. */
export const TURN_SECRET = "sim-turn-secret-0000000000000000000000000000";
const USER = process.env.USER ?? "postgres";
const ADMIN_URL = `postgres://${USER}@localhost:${DEV_PG_PORT}/postgres`;

/** Whether a dev Postgres can run here (the binaries are installed). */
export const pgInstalled = () => ["16", "17", "18"].some(v => existsSync(`/opt/homebrew/opt/postgresql@${v}/bin/pg_ctl`)) || !!findExecutable("pg_ctl");

async function admin(q: string) {
  const sql = new SQL({ url: ADMIN_URL, max: 1 });
  try { await sql.unsafe("set lock_timeout = '5s'"); await sql.unsafe(q); } finally { await sql.close(); }
}

let throwawaySeq = 0;
const THROWAWAY_DB_RE = /^pipeline_sim_\d+(?:_\d+)?$/;

export function parseThrowawayDbName(url: string): string {
  const parsed = new URL(url);
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error(`Refusing to drop non-postgres URL: ${parsed.protocol}`);
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== "localhost" && host !== "127.0.0.1") {
    throw new Error(`Refusing to drop non-local database host: ${host}`);
  }
  if (parsed.port !== String(DEV_PG_PORT)) {
    throw new Error(`Refusing to drop database on unexpected port: ${parsed.port}`);
  }
  const db = parsed.pathname.replace(/^\//, "");
  if (!THROWAWAY_DB_RE.test(db)) {
    throw new Error(`Refusing to drop non-throwaway database: ${JSON.stringify(db)}`);
  }
  return db;
}

/** A fresh migrated database of its own (pipeline_sim_<pid>_<seq>), never the dev `network` database. */
export async function throwawayDb(): Promise<string> {
  await devPgUp();
  const db = `pipeline_sim_${process.pid}_${++throwawaySeq}`;
  await admin(`create database "${db}"`);
  const url = `postgres://${USER}@localhost:${DEV_PG_PORT}/${db}`;
  await migrate(url, { lockTimeout: "5s" });
  return url;
}
export async function dropDb(url: string) {
  const db = parseThrowawayDbName(url);
  await admin(`drop database if exists "${db}" with (force)`);
}

/** One request the fake provider got, and whether it made a new message (a replayed key does not). */
export interface ProviderCall { at: number; req: SendRequest; outcome: "delivered" | "replayed" | "outage" }
export interface Delivered { at: number; key: string; to: string; text: string; media: string[]; providerId: string }

/**
 * A fake Blooio that records every request. Like Blooio, a replayed Idempotency-Key returns the original
 * message and sends nothing. It can be down (503, retryable), and it can "crash" the worker: it takes the
 * message, then never answers (the process died during the provider call).
 */
export class FakeBlooio implements ChannelAdapter {
  readonly kind = "sim" as const;
  readonly calls: ProviderCall[] = [];
  readonly delivered = new Map<string, Delivered>();
  /** Provider ids with no receipt yet (receipts() sends them as signed webhooks). */
  readonly unreceipted: string[] = [];
  /** Numbers whose messages fail after acceptance (a message.failed receipt). */
  readonly failing = new Set<string>();
  downUntil = 0;
  private crash?: () => void;
  private n = 0;
  /** `prefix`: the provider message ids (a second fake on the same database needs its own). */
  constructor(private clock: SimClock, private prefix = "sim_msg") {}

  /** The next new message is taken, then the provider call never returns; `onCrash` runs at that moment. */
  crashOnNext(onCrash: (() => void) | undefined) { this.crash = onCrash; }

  async send(req: SendRequest): Promise<SendReceipt> {
    const at = this.clock.now();
    if (at < this.downUntil) {
      this.calls.push({ at, req, outcome: "outage" });
      throw new ChannelSendError("Blooio is down (503)", "retryable", 503, "service_unavailable");
    }
    const old = this.delivered.get(req.idempotencyKey);
    if (old) { this.calls.push({ at, req, outcome: "replayed" }); return { providerMessageId: old.providerId, status: "queued", replayed: true }; }
    const providerId = `${this.prefix}_${++this.n}`;
    this.delivered.set(req.idempotencyKey, { at, key: req.idempotencyKey, to: req.to, text: req.text, media: req.mediaUrls ?? [], providerId });
    this.unreceipted.push(providerId);
    this.calls.push({ at, req, outcome: "delivered" });
    if (this.crash) { const c = this.crash; this.crash = undefined; c(); return new Promise<SendReceipt>(() => {}); }
    return { providerMessageId: providerId, chatId: `chat_${req.to}`, status: "queued", transport: "imessage" };
  }

  /** What one phone received, oldest first. */
  to(phone: string) { return [...this.delivered.values()].filter(d => d.to === phone).sort((a, b) => a.at - b.at); }
}

let evt = 0;
/** A signed Blooio webhook body (payload version 2026-10-01). */
export function messageBody(clock: SimClock, from: string, text: string, o: { id?: string; media?: string[]; at?: number } = {}) {
  const n = ++evt;
  return JSON.stringify({
    id: `evt_${n}`, type: "message.received", api_version: "2026-10-01", created_at: o.at ?? clock.now(), organization_id: "org_sim",
    data: { message_id: o.id ?? `msg_${n}`, sender: from, recipient: LINE, chat_id: from, text, protocol: "imessage", ...(o.media ? { attachments: o.media } : {}) },
  });
}
export function receiptBody(clock: SimClock, providerId: string, status: "delivered" | "failed" | "read") {
  return JSON.stringify({
    id: `evt_${++evt}`, type: `message.${status}`, api_version: "2026-10-01", created_at: clock.now(), organization_id: "org_sim",
    data: { message_id: providerId, protocol: "imessage", ...(status === "failed" ? { error: { code: "undeliverable", message: "not reachable" } } : {}) },
  });
}
export function safetyBody(clock: SimClock, action: string) {
  return JSON.stringify({ id: `evt_${++evt}`, type: "safety.state_changed", api_version: "2026-10-01", created_at: clock.now(), organization_id: "org_sim", data: { action, phone_number: LINE } });
}
export const signedRequest = (clock: SimClock, body: string, path = WEBHOOK_PATH, secret = SECRET, header = "x-blooio-signature") =>
  new Request(`http://127.0.0.1${path}`, { method: "POST", headers: { "content-type": "application/json", [header]: signBlooioPayload(secret, body, Math.floor(clock.now() / 1000)) }, body });

/** The service as production builds it, with the fake provider behind the Blooio adapter. */
export function pipelineService(url: string, clock: SimClock, fake: FakeBlooio, instance: string, env: Record<string, string> = {}, log: (s: string) => void = () => {}) {
  return new NetworkService({
    url, clock, instance, tokens: TOKENS, webhookSecret: SECRET, log,
    env: { PLATFORM_ENV: "dev", ...env },
    networks: [{ id: "ntwrk:nyc", matchingEnabled: true }, { id: "love:nyc", matchingEnabled: true }, { id: "career:nyc", matchingEnabled: true }, { id: "friendship:nyc", matchingEnabled: true }],
    network: { seed: 1 }, photoStorage: null, notify: false, relayClassifier: simulatedRelayClassifier, reviewJudge: holdEveryItem.judge,
    adapter: (_net, rt) => new BlooioAdapter({ provider: fake, clock, from: LINE, app: rt.app.id, city: rt.city, log, limits: { baseBackoffMs: 30_000 } }),
  });
}

/** Post a webhook and return the JSON result (and the status code). */
export async function post(svc: NetworkService, req: Request): Promise<{ status: number; result: string; body: any }> {
  const res = await svc.fetch(req);
  const body = await res.json().catch(() => ({}));
  return { status: res.status, result: body.result ?? body.error, body };
}

/** Advance the clock in steps, ticking the service (the tick loop of serve.ts) and sending receipts. */
export async function run(svc: NetworkService, clock: SimClock, fake: FakeBlooio, ms: number, step = 5 * MINUTE) {
  if (!Number.isFinite(ms) || ms < 0) {
    throw new Error(`Simulation duration ms must be a non-negative finite number, got ${ms}`);
  }
  if (!Number.isFinite(step) || step <= 0) {
    throw new Error(`Simulation step must be a positive finite number, got ${step}`);
  }
  for (let t = 0; t < ms; t += step) {
    clock.advance(Math.min(step, ms - t));
    await svc.inboxTick();
    for (const rt of svc.runtimes.values()) await rt.tick();
    await svc.reviewJudgeTick();
    await svc.purge();
    await receipts(svc, clock, fake);
  }
}

/** Blooio's receipts for what it accepted: delivered, or failed for a failing number. */
export async function receipts(svc: NetworkService, clock: SimClock, fake: FakeBlooio) {
  while (fake.unreceipted.length) {
    const id = fake.unreceipted[0]!;
    const d = [...fake.delivered.values()].find(x => x.providerId === id);
    if (!d) {
      throw new Error(`Missing delivered message metadata for receipt ${id}`);
    }
    const res = await post(svc, signedRequest(clock, receiptBody(clock, id, fake.failing.has(d.to) ? "failed" : "delivered")));
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Receipt webhook for ${id} failed with HTTP ${res.status}`);
    }
    fake.unreceipted.shift();
  }
}

export const staff = (svc: NetworkService, token: string, method: string, path: string, body?: unknown) =>
  svc.fetch(new Request(`http://127.0.0.1${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }));
