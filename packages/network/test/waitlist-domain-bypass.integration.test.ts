import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { MINUTE, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { signBlooioPayload } from "../../blooio/src/blooio/webhook.ts";
import { dropTestDb, pgAvailable, testDb } from "../../db/test/pg.ts";
import { createPublicApi } from "../../platform/src/api.ts";
import { siteHosts } from "../../platform/src/apps.ts";
import { PgPeopleStore } from "../../platform/src/pg-store.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService, WEBHOOK_PATH } from "../service/service.ts";

const T = 300_000;
const START = Date.UTC(2026, 11, 22, 12, 0, 0);
const SECRET = "whsec_waitlist_domain_bypass";

let url: string;
let sql: SQL;
let phoneSeq = 0;
const newPhone = () => `+1917555${String(8400 + ++phoneSeq).padStart(4, "0")}`;
let evt = 0;
const open: NetworkService[] = [];

function createService(clock: SimClock) {
  const directs: { app: string; to: string; body: string }[] = [];
  const s = new NetworkService({
    url,
    clock,
    instance: "waitlist-domain-bypass",
    log: () => {},
    env: { PLATFORM_ENV: "dev", NETWORK_ALLOW_MINORS: "0" },
    networks: [
      { id: "ntwrk:nyc", matchingEnabled: false },
      { id: "friendship:nyc", matchingEnabled: true },
      { id: "friendship:sf", matchingEnabled: true },
      { id: "love:nyc", matchingEnabled: true },
      { id: "career:nyc", matchingEnabled: true },
    ],
    devMatching: ["friendship:nyc", "friendship:sf", "love:nyc", "career:nyc"],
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

describe.skipIf(!pgAvailable)("waitlistOnly domain disable/extended bypass & fallback profile preservation (Postgres)", () => {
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

  test("waitlist-only member cannot auto-enroll into live NYC matching via disable or persist workModes/exchangeEnabled", async () => {
    const clock = new SimClock(START);
    const { s } = createService(clock);
    await s.start();

    const phone = newPhone();
    expect(await sendText(s, clock, phone, "hi")).toBe("join_asked");
    expect(await sendText(s, clock, phone, "Elena, 1991, Austin")).toBe("joined");

    const person = (await s.accounts.personFor(phone))!;
    expect(person).toBeDefined();

    // Remove any seeded domain rows so fallback derivation is exercised directly
    await sql`delete from platform.member_domains where person_id = ${person.id}::uuid`;

    // 1. memberDomains must not advertise live matching domains to a waitlist-only member
    const domainsView = await s.accounts.memberDomains(person.id, phone);
    expect(domainsView.enabledDomains).toEqual([]);
    expect(domainsView.availableDomains).toEqual([]);

    // 2. manageMemberDomains({ disable: ["love"] }) must refuse and NOT backfill/provision friendship:nyc
    const disableRes = await s.manageMemberDomains({
      personId: person.id,
      e164: phone,
      originBrand: "ntwrk",
      source: "mcp",
      disable: ["love"],
    });
    expect(disableRes.applied.disabled).toEqual([]);
    expect(disableRes.blocked).toEqual([{ domain: "love", reason: "held" }]);
    expect(disableRes.enabledDomains).toEqual([]);
    expect(disableRes.availableDomains).toEqual([]);

    // 3. updateDomains({ workModes }) must refuse and NOT persist workModes
    const workModeRes = await s.accounts.updateDomains({
      personId: person.id,
      e164: phone,
      originBrand: "ntwrk",
      source: "mcp",
      workModes: { jobsSeeking: true },
    });
    expect(workModeRes.workModes).toBeUndefined();
    expect(workModeRes.blocked).toEqual([{ domain: "career", reason: "held" }]);
    expect(await s.accounts.getWorkModes(person.id)).toBeUndefined();

    // 4. Public HTTP API POST /api/me/domains with workModes + exchangeEnabled must return 403 review
    const store = new PgPeopleStore(sql);
    const api = createPublicApi({
      store,
      now: () => clock.now(),
      otp: {
        name: "test-otp",
        send: async () => ({ code: "123456" }),
      },
      onManageDomains: input => s.manageMemberDomains(input),
    });

    const ntwrkHost = siteHosts("ntwrk")[0]!;
    const startOtp = await api.fetch(new Request(`https://${ntwrkHost}/api/auth/otp/start`, {
      method: "POST",
      headers: { "content-type": "application/json", host: ntwrkHost, origin: `https://${ntwrkHost}` },
      body: JSON.stringify({ phone }),
    }));
    expect(startOtp?.status).toBe(200);
    const verifyOtp = await api.fetch(new Request(`https://${ntwrkHost}/api/auth/otp/verify`, {
      method: "POST",
      headers: { "content-type": "application/json", host: ntwrkHost, origin: `https://${ntwrkHost}` },
      body: JSON.stringify({ phone, code: "123456" }),
    }));
    expect(verifyOtp?.status).toBe(200);
    const cookie = (verifyOtp?.headers.get("set-cookie") ?? "").split(";")[0]!;

    const getDomains = await api.fetch(new Request(`https://${ntwrkHost}/api/me/domains?details=1`, {
      method: "GET",
      headers: { host: ntwrkHost, cookie },
    }));
    expect(getDomains?.status).toBe(200);
    const getBody = await getDomains!.json();
    expect(getBody.enabledDomains).toEqual([]);
    expect(getBody.availableDomains).toEqual([]);
    expect(getBody.workModes).toBeUndefined();
    expect(getBody.exchangeEnabled).toBeUndefined();

    const postExtended = await api.fetch(new Request(`https://${ntwrkHost}/api/me/domains`, {
      method: "POST",
      headers: { "content-type": "application/json", host: ntwrkHost, origin: `https://${ntwrkHost}`, cookie },
      body: JSON.stringify({ workModes: { jobsSeeking: true }, exchangeEnabled: true }),
    }));
    expect(postExtended?.status).toBe(403);
    const postExtendedBody = await postExtended!.json();
    expect(postExtendedBody.error).toBe("review");
    expect(postExtendedBody.blocked).toEqual([{ domain: "career", reason: "held" }]);

    // Verify no live matching membership, no member_domains rows, no workModes, and no exchangeEnabled were written
    const backingMemberships = await sql<{ app_id: string }[]>`
      select app_id from platform.memberships
      where person_id = ${person.id}::uuid and app_id in ('friendship', 'love', 'career') and state <> 'removed'
    `;
    expect(backingMemberships).toEqual([]);
    expect(await s.accounts.getWorkModes(person.id)).toBeUndefined();
    const ntwrkMembership = await store.getMembership(person.id, "ntwrk");
    expect((ntwrkMembership?.profile?.lanesPreferences as { exchangeEnabled?: unknown } | undefined)?.exchangeEnabled).not.toBe(true);
  }, T);

  test("fallback-provisioned membership preserves homeCity, neighborhood, about, and redLines for launch-city member", async () => {
    const clock = new SimClock(START);
    const { s } = createService(clock);
    await s.start();

    const phone = newPhone();
    expect(await sendText(s, clock, phone, "hi")).toBe("join_asked");
    expect(await sendText(s, clock, phone, "Maya, 1990, San Francisco")).toBe("joined");

    const person = (await s.accounts.personFor(phone))!;
    const store = new PgPeopleStore(sql);
    const existingNtwrk = (await store.getMembership(person.id, "ntwrk"))!;
    await store.putMembership({
      ...existingNtwrk,
      profile: {
        ...existingNtwrk.profile,
        homeCity: "sf",
        neighborhood: "Mission",
        about: "coffee fan",
        redLines: ["no_alcohol"],
      },
    });
    // Ensure no friendship membership and no explicit member_domains rows so fallback backfill triggers on disable(["love"])
    await sql`delete from platform.memberships where person_id = ${person.id}::uuid and app_id = 'friendship'`;
    await sql`delete from platform.member_domains where person_id = ${person.id}::uuid`;

    const res = await s.accounts.updateDomains({
      personId: person.id,
      e164: phone,
      originBrand: "ntwrk",
      source: "api",
      disable: ["love"],
    });
    expect(res.applied.disabled).toEqual(["love"]);

    const friendship = await store.getMembership(person.id, "friendship");
    expect(friendship).toBeDefined();
    expect(friendship?.profile.homeCity).toBe("sf");
    expect(friendship?.profile.neighborhood).toBe("Mission");
    expect(friendship?.profile.about).toBe("coffee fan");
    expect(friendship?.profile.redLines).toEqual(["no_alcohol"]);
  }, T);
});
