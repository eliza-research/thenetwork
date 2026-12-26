import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { MINUTE, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { signBlooioPayload } from "../../blooio/src/blooio/webhook.ts";
import { dropTestDb, pgAvailable, testDb } from "../../db/test/pg.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService, WEBHOOK_PATH } from "../service/service.ts";

const T = 300_000;
const START = Date.UTC(2026, 11, 22, 5, 0, 0);
const SECRET = "whsec_waitlist_city_guards";

let url: string;
let sql: SQL;
let phoneSeq = 0;
const newPhone = () => `+1917555${String(7600 + ++phoneSeq).padStart(4, "0")}`;
let evt = 0;
const open: NetworkService[] = [];

function createService(clock: SimClock) {
  const directs: { app: string; to: string; body: string }[] = [];
  const s = new NetworkService({
    url,
    clock,
    instance: "waitlist-guards",
    log: () => {},
    env: { PLATFORM_ENV: "dev", NETWORK_ALLOW_MINORS: "0" },
    networks: [
      { id: "ntwrk:nyc", matchingEnabled: false },
      { id: "friendship:nyc", matchingEnabled: true },
      { id: "love:nyc", matchingEnabled: true },
      { id: "career:nyc", matchingEnabled: true },
    ],
    devMatching: ["friendship:nyc", "love:nyc", "career:nyc"],
    webhookSecret: SECRET,
    network: { seed: 1 },
    adapter: (_net, rt) => {
      const a = new DryRunAdapter(() => {});
      a.direct = async (to, body) => {
        directs.push({ app: rt.app.id, to, body });
        return "dry_run";
      };
      return a;
    },
  });
  open.push(s);
  return { s, directs };
}

async function sendText(s: NetworkService, clock: SimClock, from: string, body: string): Promise<string> {
  const n = ++evt;
  const raw = JSON.stringify({
    id: `evt_${n}`,
    type: "message.received",
    api_version: "2026-10-01",
    created_at: clock.now(),
    organization_id: "org_test",
    data: { message_id: `msg_${n}`, sender: from, chat_id: from, text: body, protocol: "imessage" },
  });
  const res = await s.fetch(new Request(`http://127.0.0.1${WEBHOOK_PATH}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-blooio-signature": signBlooioPayload(SECRET, raw, Math.floor(clock.now() / 1000)),
    },
    body: raw,
  }));
  expect(res.status).toBe(200);
  clock.advance(MINUTE);
  return (await res.json()).result as string;
}

describe.skipIf(!pgAvailable)("waitlistCity live-matching, stale-geo, and post-join safety guards (Postgres)", () => {
  beforeAll(async () => {
    url = await testDb();
    sql = new SQL({ url, max: 2 });
  }, T);

  afterEach(async () => {
    for (const s of open.splice(0)) await s.close().catch(() => {});
  });

  afterAll(async () => {
    for (const s of open) await s.close().catch(() => {});
    await sql?.close();
    await dropTestDb();
  });

  test("waitlist-only member cannot be silently enrolled into live NYC matching lanes via manageMemberDomains or SMS enable", async () => {
    const clock = new SimClock(START);
    const { s } = createService(clock);
    await s.start();

    const phone = newPhone();
    expect(await sendText(s, clock, phone, "hi")).toBe("join_asked");
    expect(await sendText(s, clock, phone, "Konstantin, 1990, Berlin")).toBe("joined");

    const person = (await s.accounts.personFor(phone))!;
    expect(person).toBeDefined();

    // Direct manageMemberDomains (API/MCP) must refuse enabling live matching domains while waitlist-only
    const apiRes = await s.manageMemberDomains({
      personId: person.id,
      e164: phone,
      originBrand: "ntwrk",
      source: "mcp",
      enable: ["love", "friendship", "career"],
    });
    expect(apiRes.applied.enabled).toEqual([]);
    expect(apiRes.blocked.map(b => b.domain).sort()).toEqual(["career", "friendship", "love"]);

    // SMS "enable dating" must also refuse provisioning a live NYC love membership
    expect(await sendText(s, clock, phone, "enable dating")).toBe("handled");

    const backingMemberships = await sql<{ app_id: string }[]>`
      select app_id from platform.memberships
      where person_id = ${person.id}::uuid and app_id in ('friendship', 'love', 'career') and state <> 'removed'
    `;
    expect(backingMemberships).toEqual([]);
  }, T);

  test("waitlistCity signup clears stale pending homeCity/zip/neighborhood and blocks /connect + unmet_ask on safety quarantine or minor signal", async () => {
    const clock = new SimClock(START);
    const { s } = createService(clock);
    await s.start();

    // 1. Stale NYC zip from prior turn must not leak into Berlin waitlist profile
    const stalePhone = newPhone();
    expect(await sendText(s, clock, stalePhone, "hi")).toBe("join_asked");
    expect(await sendText(s, clock, stalePhone, "10012")).toBe("join_asked");
    expect(await sendText(s, clock, stalePhone, "Nadia, 1991, Berlin")).toBe("joined");

    const stalePerson = (await s.accounts.personFor(stalePhone))!;
    const [staleRow] = await sql<{ profile: Record<string, unknown> }[]>`
      select profile from platform.memberships where person_id = ${stalePerson.id}::uuid and app_id = 'ntwrk'
    `;
    expect(staleRow?.profile.waitlistCity).toBe("Berlin");
    expect(staleRow?.profile.homeCity).toBeUndefined();
    expect(staleRow?.profile.zip).toBeUndefined();
    expect(staleRow?.profile.neighborhood).toBeUndefined();

    // 2. Existing person with open minor signal joining with waitlistCity must not receive /connect or write unmet_ask
    const signalPhone = newPhone();
    const signalPerson = await s.accounts.createPerson(signalPhone, "inbound_message", 25);
    await sql`
      insert into platform.person_minor_signals (person_id, at)
      values (${signalPerson.id}::uuid, ${new Date(clock.now())})
    `;
    expect(await sendText(s, clock, signalPhone, "hi")).toBe("join_asked");
    expect(await sendText(s, clock, signalPhone, "Alex, 1990, Berlin")).toBe("joined");

    const [sigMember] = await sql<{ id: string }[]>`
      select m.id from network.members m where m.app_id = 'ntwrk' and m.person_id = ${signalPerson.id}::uuid
    `;
    expect(sigMember).toBeDefined();
    const msgs = await sql<{ body: string }[]>`
      select body from network.messages where member_id = ${sigMember!.id} and direction = 'outbound' order by ts, id
    `;
    expect(msgs.map(m => m.body).join("\n")).not.toContain("ntwrk.party/connect");

    const unmet = await s.runtimeFor("ntwrk")!.scoped(tx => tx<{ id: string }[]>`
      select id from network.events where app_id = 'ntwrk' and actor_id = ${sigMember!.id} and type = 'unmet_ask'
    `);
    expect(unmet).toEqual([]);
  }, T);
});
