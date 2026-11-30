import { afterAll, beforeAll, expect, test } from "vitest";
import { randomUUID } from "node:crypto";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import { SimClock, MINUTE } from "@thenetwork/core";
import { applySchema, devPgUp, DEV_PG_PORT } from "../../db/dev-pg.ts";
import { pgAvailable } from "../../platform/test/pg.ts";
import { APPS } from "../../platform/src/apps.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";

const db = `network_thread_updates_${randomUUID().replaceAll("-", "")}`;
const admin = new SQL({ url: `postgres://${process.env.USER ?? "postgres"}@127.0.0.1:${DEV_PG_PORT}/postgres`, max: 1 });
const url = `postgres://${process.env.USER ?? "postgres"}@127.0.0.1:${DEV_PG_PORT}/${db}`;
const secret = "synthetic-thread-updates-test-secret-20261130";
const clock = new SimClock(Date.UTC(2026, 10, 30, 16));
let sql: SQL, service: NetworkService, server: HttpServer;

const turn = (id: string, from: string, text: string): TurnRequest =>
  ({ messageId: id, from, text, channel: "blooio", to: null, transport: "imessage", receivedAt: clock.now(), app: "friends" });
const post = async (input: TurnRequest) => {
  const body = JSON.stringify(input);
  return fetch(new URL(TURN_PATH, server.url), {
    method: "POST",
    headers: { "content-type": "application/json", ...await svcSign(secret, { method: "POST", path: TURN_PATH, id: input.messageId, body, nowS: Math.floor(clock.now() / 1000) }) },
    body,
  });
};

beforeAll(async () => {
  if (!pgAvailable) return;
  await devPgUp();
  await admin.unsafe(`create database ${db}`);
  await applySchema(url, { lockTimeout: "5s" });
  sql = new SQL({ url, max: 2 });
  service = new NetworkService({
    url, clock, photoStorage: null, instance: "thread-updates-integration",
    env: { PLATFORM_ENV: "dev", PLATFORM_HASH_KEY: "synthetic-thread-updates-hash-key", SERVICE_TURN_SECRET: secret },
    networks: [{ id: "friends:nyc", matchingEnabled: false }],
    network: { seed: 1 },
    adapter: () => new DryRunAdapter(() => {}),
    log: () => {},
  });
  await service.start();
  server = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: req => service.fetch(req) });
}, 120_000);
afterAll(async () => {
  await server?.stop(true);
  await service?.close();
  await sql?.close();
  await admin.unsafe(`drop database if exists ${db} with (force)`).catch(() => {});
  await admin.close();
});

test.skipIf(!pgAvailable)("a gate-failing summary is withheld unseen while the thread shows the other updates", async () => {
  const phone = "+12125550841";
  const app = APPS.friends;
  await service.accounts.invite(app, phone);
  const person = (await service.accounts.personFor(phone))!;
  const joined = await service.accounts.join(app, { e164: phone, personId: person.id }, {
    firstName: "Ari", age: 31, homeCity: "nyc", consent: { sms: true, wording: app.consent.text },
  });
  expect(joined.ok).toBe(true);
  const notify = service.notify!;
  await sql`insert into network.opportunities (id,app_id,kind,state,source,city,objective)
    values ('closed-plan','friends','group','SKIPPED','network','nyc','A stopped plan')`;
  await notify.add({ personId: person.id, app: "friends", eventType: "info", subjectId: "walk-tomorrow", urgency: "normal", summary: "Your walk is tomorrow." }, clock.now());
  clock.advance(MINUTE);
  await notify.add({ personId: person.id, app: "friends", eventType: "info", subjectId: "call-details", urgency: "normal", summary: "Call 415-555-0199 for the details." }, clock.now());
  clock.advance(MINUTE);
  await notify.add({ personId: person.id, app: "friends", eventType: "info", subjectId: "closed-plan", urgency: "normal", summary: "Your stopped plan update." }, clock.now());

  const response = await post(turn("thread-updates-1", phone, "updates"));
  const body = await response.json() as any;

  const rows = await sql`select subject_id, seen_at from notify.inbox_items where person_id = ${person.id} order by subject_id`;
  const bySubject = new Map(rows.map((r: any) => [r.subject_id, r.seen_at]));
  expect(bySubject.get("call-details"), `status=${response.status} body=${JSON.stringify(body)}`).toBeNull();
  expect(bySubject.get("walk-tomorrow")).not.toBeNull();
  expect(bySubject.get("closed-plan")).not.toBeNull();
  expect(response.status, JSON.stringify(body)).toBe(200);
  expect(body.replies.join("\n")).toContain("Your walk is tomorrow.");
  expect(body.replies.join("\n")).not.toContain("415-555-0199");
  expect(body.replies.join("\n")).not.toContain("Your stopped plan update.");
}, 60_000);
