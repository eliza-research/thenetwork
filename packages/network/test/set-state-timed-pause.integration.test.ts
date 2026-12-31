// Real signed HTTP -> NetworkService -> /internal/set-state -> network.members on PostgreSQL.
// spec/participationControls.md, "Pause and resume apply immediately to matching"
// spec/participationWindow.md, "A window starts inclusively and ends exclusively"
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import { afterAll, beforeAll, expect, test } from "vitest";
import { randomUUID } from "node:crypto";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { DAY, MINUTE, publicAppId, SimClock } from "@thenetwork/core";
import { cloneTestDb, DEV_PG_PORT } from "../../db/dev-pg.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { SET_STATE_PATH, TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";

const db = `network_set_state_timed_pause_${randomUUID().replaceAll("-", "")}`;
const admin = new SQL({ url: `postgres://${process.env.USER ?? "postgres"}@127.0.0.1:${DEV_PG_PORT}/postgres`, max: 1 });
const url = `postgres://${process.env.USER ?? "postgres"}@127.0.0.1:${DEV_PG_PORT}/${db}`;
const secret = "synthetic-set-state-timed-pause-fixture-20261218";
const clock = new SimClock(Date.UTC(2026, 10, 16, 16));
const phone = "+12125550281";
let sql: SQL, service: NetworkService, server: HttpServer, memberId: string;

const post = async (path: string, body: Record<string, unknown>) => {
  const raw = JSON.stringify(body);
  const id = path === SET_STATE_PATH ? String(body.idempotencyKey) : String(body.messageId);
  return fetch(new URL(path, server.url), { method: "POST", headers: { "content-type": "application/json",
    ...await svcSign(secret, { method: "POST", path, id, body: raw, nowS: Math.floor(clock.now() / 1000) }) }, body: raw });
};
const turn = (messageId: string, text: string): TurnRequest => ({ messageId, channel: "blooio", from: phone, to: null, text,
  transport: "imessage", receivedAt: clock.now(), app: publicAppId("friendship") });
const text = async (messageId: string, body: string) => {
  clock.advance(MINUTE);
  const res = await post(TURN_PATH, turn(messageId, body) as unknown as Record<string, unknown>);
  expect(res.status).toBe(200);
  return await res.json() as { outcome: string; memberId?: string };
};
/** The agent's SET_STATE action for the member's open turn `open`. */
const setState = async (open: string, key: string, state: string, until: number | null, from: number | null = null) => {
  const res = await post(SET_STATE_PATH, { channel: "blooio", messageId: open, app: publicAppId("friendship"), memberId,
    idempotencyKey: key, state, from: from === null ? null : new Date(from).toISOString(), until: until === null ? null : new Date(until).toISOString(), note: null });
  expect(res.status).toBe(200);
  return await res.json() as { previous: string; current: string; unchanged: boolean };
};
const stored = async () => (await sql`select participation_state from network.members where app_id='friendship' and id=${memberId}`)[0]!.participation_state as string;
const shared = async () => (await service.runtimeFor("friendship")!.sharedContext(memberId))!.state;

beforeAll(async () => {
  await cloneTestDb(db, { skipUp: true });
  sql = new SQL({ url, max: 4 });
  service = new NetworkService({ url, clock, photoStorage: null, instance: "set-state-timed-pause", env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: secret },
    networks: [{ id: "friendship:nyc", matchingEnabled: false }], network: { seed: 1 }, log: () => {},
    adapter: () => { const a = new DryRunAdapter(() => {}); a.deliver = async rows => rows.map(row => ({ id: row.id, status: "dry_run" })); a.direct = async () => "dry_run"; return a; } });
  await service.start();
  server = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: req => service.fetch(req) });
  for (const [index, body] of ["friends.help", "Ari, 29", "I enjoy hiking and cooking", "Saturday afternoons work for me", "Small groups are good"].entries()) {
    await text(`setup-${index}`, body);
  }
}, 120_000);

afterAll(async () => {
  await server?.stop(true); await service?.close(); await sql?.close();
  await admin.unsafe(`drop database if exists ${db} with (force)`); await admin.close();
});

test("a timed pause set through the agent lifts at its end, also for a member who was already paused", async () => {
  const open = await text("open-1", "Tell me something about the weather");
  expect(open.outcome).toBe("open");
  memberId = open.memberId!;

  // Control: a member who is not paused asks the agent to pause until tomorrow. The pause lifts at its end.
  expect(await stored()).toBe("normal");
  await setState("open-1", "pause-day", "paused", clock.now() + DAY);
  expect(await shared()).toBe("paused");
  clock.advance(DAY + MINUTE);
  expect(await shared()).not.toBe("paused");
  expect(await stored()).toBe("normal");

  // The member pauses with a text (no end), then asks the agent to pause only until two days from now.
  await text("pause-text", "pause");
  expect(await stored()).toBe("paused");
  const open2 = await text("open-2", "Tell me something about the weather");
  expect(open2.outcome).toBe("open");
  // The plugin's SET_STATE sends whole days: from the start of today until the start of the end day.
  const today = Math.floor(clock.now() / DAY) * DAY;
  const receipt = await setState("open-2", "pause-two-days", "paused", today + 2 * DAY, today);
  expect(receipt).toMatchObject({ previous: "paused", current: "paused", unchanged: false });
  expect(await shared()).toBe("paused");
  clock.advance(today + 2 * DAY + MINUTE - clock.now());
  // The window has ended: the member is back in matching, as after the texted "pause for 2 days" (#887).
  expect.soft(await shared()).not.toBe("paused");
  expect.soft(await stored()).toBe("normal");
}, 120_000);

test("an open window on a paused member ends back in the pause, and a pause without an end stays", async () => {
  await text("pause-text-2", "pause");
  expect(await stored()).toBe("paused");
  const open3 = await text("open-3", "Tell me something about the weather");
  expect(open3.outcome).toBe("open");
  // Control: "open until tomorrow" is a break from the pause, not its end.
  await setState("open-3", "open-day", "open", clock.now() + DAY);
  expect(await shared()).toBe("open");
  clock.advance(DAY + MINUTE);
  expect(await shared()).toBe("paused");
  expect(await stored()).toBe("paused");
  // Control: a pause window that starts later does not end the pause now, and the member stays paused after it.
  const open4 = await text("open-4", "Tell me something about the weather");
  expect(open4.outcome).toBe("open");
  const later = await post(SET_STATE_PATH, { channel: "blooio", messageId: "open-4", app: publicAppId("friendship"), memberId,
    idempotencyKey: "pause-later", state: "paused", from: new Date(clock.now() + DAY).toISOString(),
    until: new Date(clock.now() + 2 * DAY).toISOString(), note: null });
  expect(later.status).toBe(200);
  expect(await shared()).toBe("paused");
  expect(await stored()).toBe("paused");
  clock.advance(3 * DAY);
  expect(await shared()).toBe("paused");
  // Control: a pause with no end stays.
  await setState("open-4", "pause-forever", "paused", null);
  clock.advance(30 * DAY);
  expect(await shared()).toBe("paused");
  expect(await stored()).toBe("paused");
}, 120_000);
