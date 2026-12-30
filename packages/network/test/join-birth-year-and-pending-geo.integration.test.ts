import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { MINUTE, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { signBlooioPayload } from "../../blooio/src/blooio/webhook.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { APPS, type AppId } from "../../platform/src/apps.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService, WEBHOOK_PATH } from "../service/service.ts";
import { START } from "./mini.ts";

const T = 300_000;
const SECRET = "whsec_shared_year_geo", APP_SECRET = "whsec_app_year_geo";
const NETS = [{ id: "ntwrk:nyc" }, { id: "friendship:nyc" }, { id: "love:nyc", matchingEnabled: false }, { id: "career:nyc", matchingEnabled: false }];

let url: string;
let sql: SQL;
let phoneSeq = 0;
let evt = 0;
const open: NetworkService[] = [];
const newPhone = () => `+121255504${String(10 + ++phoneSeq).padStart(2, "0")}`;

function createService(clock: SimClock) {
  const s = new NetworkService({
    url, clock, instance: "join-year-geo", log: () => {}, env: { PLATFORM_ENV: "dev", NETWORK_ALLOW_MINORS: "1" }, networks: NETS, apps: APPS,
    tokens: "admin:adm-tok,reviewer:rev-tok", webhookSecret: SECRET, webhookSecrets: { friendship: APP_SECRET, love: APP_SECRET },
    network: { seed: 1 },
    adapter: () => new DryRunAdapter(() => {}),
  });
  open.push(s);
  return s;
}

async function text(s: NetworkService, clock: SimClock, from: string, body: string, o: { app?: AppId } = {}) {
  const n = ++evt;
  const raw = JSON.stringify({
    id: `evt_${n}`, type: "message.received", api_version: "2026-10-01", created_at: clock.now(), organization_id: "org_test",
    data: { message_id: `msg_${n}`, sender: from, chat_id: from, text: body, protocol: "imessage" },
  });
  const res = await s.fetch(new Request(`http://127.0.0.1${WEBHOOK_PATH}${o.app ? `/${o.app}` : ""}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-blooio-signature": signBlooioPayload(o.app ? APP_SECRET : SECRET, raw, Math.floor(clock.now() / 1000)) },
    body: raw,
  }));
  expect(res.status).toBe(200);
  clock.advance(MINUTE);
  return (await res.json()).result as string;
}

const memberAge = async (app: AppId, e164: string) =>
  (await sql`select m.age from network.members m join platform.phone_identities ph on ph.person_id = m.person_id where m.app_id = ${app} and ph.e164 = ${e164}`)[0]?.age as number | undefined;
const membershipId = async (app: AppId, e164: string) =>
  (await sql`select ms.member_id from platform.memberships ms join platform.phone_identities ph on ph.person_id = ms.person_id where ms.app_id = ${app} and ph.e164 = ${e164}`)[0]?.member_id as string | undefined;

describe.skipIf(!pgAvailable)("text join birth-year child age preservation and cross-app pending geo isolation (Postgres)", () => {
  beforeAll(async () => {
    url = await migratedDb("join_year_geo");
    sql = new SQL({ url, max: 2 });
  }, T);

  afterEach(async () => {
    for (const s of open.splice(0)) await s.close().catch(() => {});
  });

  afterAll(async () => {
    for (const s of open) await s.close().catch(() => {});
    await sql?.close();
    if (url) await dropDb(url);
  });

  test("a conflicting birth year cannot erase a child's stated age on a later join attempt", async () => {
    const clock = new SimClock(START);
    const s = createService(clock);
    const p = newPhone();
    expect(await text(s, clock, p, "Sam, 12, 1995")).toBe("under_age");
    expect(await text(s, clock, p, "Sam, 1995")).toBe("under_age");
    expect(await membershipId("ntwrk", p)).toBeUndefined();
  }, T);

  test("a boundary year keeps a pending minor age on friends.help", async () => {
    const clock = new SimClock(START);
    const s = createService(clock);
    const p = newPhone();
    expect(await text(s, clock, p, "15", { app: "friendship" })).toBe("join_asked");
    expect(await text(s, clock, p, "Sam, 2008", { app: "friendship" })).toBe("joined");
    expect(await memberAge("friendship", p)).toBe(15);
  }, T);

  test("a join on another app in the same city does not inherit a pending ZIP or neighborhood", async () => {
    const clock = new SimClock(START);
    const s = createService(clock);
    const p = newPhone();
    expect(await text(s, clock, p, "10012", { app: "friendship" })).toBe("join_asked");
    expect(await text(s, clock, p, "Sam, 1995, NYC", { app: "love" })).toBe("joined");
    const person = await s.accounts.personFor(p);
    const membership = await s.people.getMembership(person!.id, "love");
    expect(membership?.profile).toMatchObject({ homeCity: "nyc" });
    expect(membership?.profile).not.toHaveProperty("zip");
    expect(membership?.profile).not.toHaveProperty("neighborhood");
  }, T);
});
