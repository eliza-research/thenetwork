// spec/memberDomains.md, "Story: Enable domains safely by brand and age". Joining another app adds its domain.
// Real service, signed /turn and PostgreSQL. A shared-line Network member who has not answered
// "what are you looking for?" has no domain rows: Friendship comes from the membership fallback.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "vitest";
import { MINUTE, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { cloneTestDb, DEV_PG_PORT } from "../../db/dev-pg.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";

const db = `network_join_domains_${randomUUID().replaceAll("-", "")}`;
const admin = new SQL({ url: `postgres://${process.env.USER ?? "postgres"}@127.0.0.1:${DEV_PG_PORT}/postgres`, max: 1 });
const url = `postgres://${process.env.USER ?? "postgres"}@127.0.0.1:${DEV_PG_PORT}/${db}`;
const secret = "synthetic-join-domains-test-secret-20261214";
const clock = new SimClock(Date.UTC(2026, 9, 9, 16));
let sql: SQL, service: NetworkService, server: HttpServer;

beforeAll(async () => {
  await cloneTestDb(db, { skipUp: true });
  sql = new SQL({ url, max: 2 });
  service = new NetworkService({
    url, clock, photoStorage: null, instance: "join-domains-integration",
    env: { PLATFORM_ENV: "dev", PLATFORM_HASH_KEY: "synthetic-join-domains-hash-key", SERVICE_TURN_SECRET: secret },
    networks: [{ id: "ntwrk:nyc", matchingEnabled: false }, { id: "slop:nyc", matchingEnabled: false }, { id: "friends:nyc", matchingEnabled: false }],
    network: { seed: 1 },
    adapter: () => new DryRunAdapter(() => {}),
    log: () => {},
  });
  await service.start();
  server = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: req => service.fetch(req) });
}, 120_000);

afterAll(async () => {
  try {
    await server?.stop(true);
    await service?.close();
    await sql?.close();
    await admin.unsafe(`drop database if exists ${db}`);
  } finally {
    await admin.close();
  }
});

const say = async (id: string, from: string, text: string): Promise<string> => {
  clock.advance(MINUTE);
  const input: TurnRequest = { messageId: id, from, text, channel: "blooio", to: null, transport: "imessage", receivedAt: clock.now() };
  const body = JSON.stringify(input);
  const res = await fetch(new URL(TURN_PATH, server.url), {
    method: "POST",
    headers: { "content-type": "application/json", ...await svcSign(secret, { method: "POST", path: TURN_PATH, id, body, nowS: Math.floor(clock.now() / 1000) }) },
    body,
  });
  expect(res.status).toBe(200);
  return ((await res.json() as { replies?: string[] }).replies ?? []).join(" ");
};

const apps = async (phone: string) => (await service.people.memberships((await service.accounts.personFor(phone))!.id)).map(m => `${m.app}:${m.state}`).sort();

test("a Network member keeps Friendship after joining slop by text", async () => {
  const phone = "+12125550731";
  await say("keep-hello", phone, "hello");
  expect(await say("keep-ntwrk-name", phone, "Noa, 31")).toMatch(/What are you looking for/);
  expect(await apps(phone)).toEqual(["ntwrk:active"]);
  const person = (await service.accounts.personFor(phone))!;
  expect(await service.people.listMemberDomains(person.id)).toMatchObject([{ domain: "friendship", enabled: true, source: "membership_fallback" }]);
  expect(await say("keep-list-before", phone, "domains")).toMatch(/^Active domains: Friendship\./);

  expect(await say("keep-join-slop", phone, "join slop")).toMatch(/To join slop/);
  expect(await say("keep-slop-name", phone, "Noa, 31")).toMatch(/^Hi Noa/);
  expect(await apps(phone)).toEqual(["ntwrk:active", "slop:active"]);
  expect((await service.memberDomains(person.id, phone)).enabledDomains).toEqual(["dating", "friendship"]);
  expect(await say("keep-list-after", phone, "domains")).toMatch(/^Active domains: Dating, Friendship\./);
}, 60_000);
