import { afterAll, beforeAll, expect, test } from "vitest";
import { DAY, MINUTE, SimClock } from "@thenetwork/core";
import { SQL } from "@thenetwork/core/runtime/postgres";
import { dropDb, migratedDb } from "../../db/test/pg.ts";
import { APPS } from "../../platform/src/apps.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";

const T = 180_000;
const ADMIN = "reliability-test-admin-token-0123456789abcdef";
let url: string, sql: SQL, service: NetworkService, clock: SimClock;

beforeAll(async () => {
  url = await migratedDb("reliability_expired_strikes");
  sql = new SQL({ url, max: 4 });
  clock = new SimClock(Date.UTC(2026, 9, 12, 16));
  service = new NetworkService({
    url, clock, env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: "x".repeat(48) },
    networks: [{ id: "ntwrk:nyc", matchingEnabled: false }] as never, tokens: `admin@ntwrk:${ADMIN}`,
    adapter: (_net, rt) => new BlooioAdapter({ app: rt.app.id, city: rt.city, from: "+12125550160", clock, env: {}, log: () => {},
      provider: { kind: "sim", send: async r => ({ providerMessageId: `sim:${r.idempotencyKey}`, status: "sent" }) } }),
    notify: false, log: () => {},
    publicApi: { minStartMs: 0, minVerifyMs: 0, otp: { name: "fake", send: async () => ({ code: "123456" }) } },
  });
  await service.start();
}, T);
afterAll(async () => { await service?.close(); await sql?.close(); if (url) await dropDb(url); });

const api = (path: string, body: unknown, cookie?: string) => service.publicFetch(new Request(`http://localhost:5101${path}`, {
  method: "POST", headers: { host: "localhost:5101", origin: "http://localhost:5101", "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) }));

async function join(phone: string, firstName: string) {
  clock.advance(MINUTE);
  await api("/api/auth/otp/start", { phone });
  const v = await api("/api/auth/otp/verify", { phone, code: "123456" });
  const sid = v.headers.getSetCookie()[0]!.split(";")[0]!;
  expect((await api("/api/join", { firstName, birthdate: "1994-06-15", homeCity: "nyc", consent: { sms: true, wording: APPS.ntwrk.consent.text } }, sid)).status).toBe(200);
  const personId = (await service.accounts.personFor(phone))!.id;
  const memberId = (await service.people.getMembership(personId, "ntwrk"))!.memberId;
  return { personId, memberId };
}

async function record(memberId: string, personId: string, kind: string) {
  const rt = service.main as unknown as { writeReliability(tx: SQL, c: unknown[]): Promise<void> };
  await sql.begin(async tx => {
    await tx`select set_config('app.app_id', 'ntwrk', true)`;
    await rt.writeReliability(tx as unknown as SQL, [{ memberId, personId, kind }]);
  });
}

async function status(memberId: string) {
  return (await (await service.fetch(new Request(`http://localhost/apps/ntwrk/members/${encodeURIComponent(memberId)}/reliability`,
    { headers: { authorization: `Bearer ${ADMIN}` } }))).json() as { reliability: { effectiveStrikes: number; tier: string; daysUntilCoolOffLifts: number | null } }).reliability;
}

test("the stored ledger does not bring expired late cancellations back", async () => {
  const { personId, memberId } = await join("+12125550191", "Ana");
  await record(memberId, personId, "late_cancel_4h");
  clock.advance(DAY);
  await record(memberId, personId, "late_cancel_4h");
  expect((await status(memberId)).effectiveStrikes).toBe(4);
  clock.advance(200 * DAY);
  expect(await status(memberId)).toMatchObject({ effectiveStrikes: 0, tier: "RelOk" });
  await record(memberId, personId, "late_cancel_24h");
  const [row] = await sql`select strikes, late_cancels_4h, late_cancels_24h from platform.member_reliability where person_id=${personId}`;
  expect(Number(row!.strikes)).toBe(1);
  expect(await status(memberId)).toMatchObject({ effectiveStrikes: 1, tier: "RelOk" });
}, T);

test("staff reduce_strikes on late-cancellation strikes lowers the effective count", async () => {
  const { personId, memberId } = await join("+12125550192", "Bea");
  for (const kind of ["late_cancel_4h", "late_cancel_4h", "late_cancel_24h"]) await record(memberId, personId, kind);
  expect((await status(memberId)).effectiveStrikes).toBe(5);
  const res = await service.fetch(new Request("http://localhost/apps/ntwrk/reliability/clear", { method: "POST",
    headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
    body: JSON.stringify({ memberId, mode: "reduce_strikes", reduceBy: 2, note: "Two were our error" }) }));
  expect(res.status).toBe(200);
  const out = await res.json() as { after: { effectiveStrikes: number; tier: string } };
  expect(out.after).toMatchObject({ effectiveStrikes: 3, tier: "RelConfirmRequired" });
  expect(await status(memberId)).toMatchObject({ effectiveStrikes: 3, tier: "RelConfirmRequired" });
}, T);
