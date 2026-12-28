import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { MINUTE, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { signBlooioPayload } from "../../blooio/src/blooio/webhook.ts";
import { dropTestDb, pgAvailable, testDb } from "../../db/test/pg.ts";
import { APPS, type AppId } from "../../platform/src/apps.ts";
import { PgPeopleStore } from "../../platform/src/pg-store.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService, WEBHOOK_PATH } from "../service/service.ts";

const T = 180_000;
const START = Date.UTC(2026, 10, 22, 17);
const SECRET = "whsec_qa_db_hardening";

let url: string;
let sql: SQL;
let seq = 0;
let evt = 0;
const nextPhone = () => `+1917555${String(6100 + ++seq).padStart(4, "0")}`;
const open: NetworkService[] = [];

function createService(clock: SimClock, instance = "qa-db") {
  const directs: { app: string; to: string; body: string }[] = [];
  const s = new NetworkService({
    url,
    clock,
    instance,
    photoStorage: null,
    log: () => {},
    env: { PLATFORM_ENV: "dev", CLEF_RATINGS: "off" },
    networks: [
      { id: "ntwrk:nyc", matchingEnabled: false },
      { id: "friendship:nyc", matchingEnabled: false },
      { id: "love:nyc", matchingEnabled: false },
      { id: "career:nyc", matchingEnabled: false },
    ],
    tokens: "admin:adm-tok,safety:safe-tok",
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

async function joinAdult(s: NetworkService, phone: string, firstName: string, app: AppId = "ntwrk", age = 26) {
  const res = await s.accounts.join(APPS[app], { e164: phone, personId: null }, {
    firstName,
    age,
    homeCity: "nyc",
    consent: { sms: true, wording: APPS[app].consent.text },
  });
  expect(res.ok).toBe(true);
  if (!res.ok) throw new Error(res.error);
  return res.membership;
}

async function dealbreakerFacets(app: AppId, memberId: string) {
  return sql.begin(async tx => {
    await tx`select set_config('app.app_id', ${app}, true)`;
    const rows = await tx<{ value: string }[]>`
      select value from network.facets
      where app_id = ${app} and member_id = ${memberId} and kind = 'boundary' and 'dealbreaker' = any(tags)
      order by value asc
    `;
    return rows.map(r => r.value);
  });
}

async function profileOf(personId: string, app: AppId) {
  const [row] = await sql<{ profile: Record<string, unknown> }[]>`
    select profile from platform.memberships where person_id = ${personId}::uuid and app_id = ${app}
  `;
  return row?.profile ?? {};
}

describe.skipIf(!pgAvailable)("QA stats and dealbreakers authorization & safety hardening (Postgres)", () => {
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

  test("safety-quarantined and minor-signal members cannot save dealbreakers, and review-held sibling memberships are not mutated", async () => {
    const clock = new SimClock(START);
    const { s } = createService(clock, "db-auth");
    await s.start();
    const people = new PgPeopleStore(sql);

    const alexPhone = nextPhone();
    const alexNtwrk = await joinAdult(s, alexPhone, "Alex", "ntwrk", 27);
    const alexFriend = await joinAdult(s, alexPhone, "Alex", "friendship", 27);

    // Put friendship membership under review and add a custom profile marker on ntwrk
    await sql`update platform.memberships set review = 'recycled_number' where person_id = ${alexNtwrk.personId}::uuid and app_id = 'friendship'`;
    await sql`update platform.memberships set profile = profile || '{"customNote":"keep-me"}'::jsonb where person_id = ${alexNtwrk.personId}::uuid and app_id = 'ntwrk'`;

    // 1. While Alex has an active safety quarantine, dealbreakers must NOT be saved
    await s.accounts.recordSafetyQuarantine(alexNtwrk.personId, "urgent_report:test", "ntwrk", null, clock.now());
    await sendText(s, clock, alexPhone, "Dealbreakers: no smokers, loud clubs");
    expect((await profileOf(alexNtwrk.personId, "ntwrk")).dealbreakers).toBeUndefined();
    expect(await dealbreakerFacets("ntwrk", alexNtwrk.memberId)).toEqual([]);

    // 2. After quarantine is cleared, dealbreakers save to active unreviewed ntwrk (preserving customNote),
    //    but MUST NOT mutate the review-held friendship sibling membership
    await s.accounts.clearSafetyQuarantine(alexNtwrk.personId, clock.now());
    expect(await sendText(s, clock, alexPhone, "Dealbreakers: no smokers, loud clubs")).toBe("handled");
    const ntwrkProfile = await profileOf(alexNtwrk.personId, "ntwrk");
    const friendProfile = await profileOf(alexFriend.personId, "friendship");
    expect(ntwrkProfile.customNote).toBe("keep-me");
    expect(ntwrkProfile.dealbreakers).toEqual(["no smokers", "loud clubs"]);
    expect(friendProfile.dealbreakers).toBeUndefined();
    expect(await dealbreakerFacets("ntwrk", alexNtwrk.memberId)).toEqual(["loud clubs", "no smokers"]);

    // 3. A member with an open minor signal cannot save dealbreakers or boundary facets
    const minorSigPhone = nextPhone();
    const minorSigMember = await joinAdult(s, minorSigPhone, "Jordan", "ntwrk", 25);
    await sql`insert into platform.person_minor_signals (person_id, at) values (${minorSigMember.personId}::uuid, ${new Date(clock.now())}) on conflict (person_id) do nothing`;
    await sendText(s, clock, minorSigPhone, "Dealbreakers: no smokers");
    expect((await profileOf(minorSigMember.personId, "ntwrk")).dealbreakers).toBeUndefined();
    expect(await dealbreakerFacets("ntwrk", minorSigMember.memberId)).toEqual([]);
    void people;
  }, T);

  test("QA stats and pre-join stats exclude banned, review-held, safety-quarantined, and minor accounts", async () => {
    const clock = new SimClock(START);
    // Clean any leftover rows from prior test before starting NetworkService so runtime state matches DB
    await sql`truncate platform.memberships, platform.people, platform.phone_identities, platform.bans, platform.person_safety_quarantine, platform.staff_safety_holds, platform.person_minor_signals, platform.signup_eligibility, network.messages cascade`;
    const { s, directs } = createService(clock, "qa-stats");
    await s.start();

    // 2 legitimate eligible adult NYC members (onboarded via SMS/iMessage flow)
    const alicePhone = nextPhone();
    await sendText(s, clock, alicePhone, "hi");
    expect(await sendText(s, clock, alicePhone, "Alice, 1998, 10012")).toBe("joined");
    const [aliceRow] = await sql<{ id: string }[]>`
      select m.id from network.members m
      join platform.phone_identities ph on ph.person_id = m.person_id
      where m.app_id = 'ntwrk' and ph.e164 = ${alicePhone}
    `;
    const alice = { memberId: aliceRow!.id };
    await joinAdult(s, nextPhone(), "Blake", "ntwrk", 29);

    // 4 ineligible accounts that must NOT be counted:
    // (a) banned
    const bannedPhone = nextPhone();
    const bannedMember = await joinAdult(s, bannedPhone, "Banned", "ntwrk", 30);
    await sql`
      insert into platform.bans (id, scope, person_id, phone_hash, reason, banned_by, at)
      values (${`ban_${randomUUID()}`}, 'person', ${bannedMember.personId}::uuid, ${s.accounts.phoneHash(bannedPhone)}, 'test', 'staff', ${new Date(clock.now())})
    `;
    // (b) review-held
    const reviewMember = await joinAdult(s, nextPhone(), "InReview", "ntwrk", 31);
    await sql`update platform.memberships set review = 'recycled_number' where person_id = ${reviewMember.personId}::uuid and app_id = 'ntwrk'`;
    // (c) safety-quarantined
    const quarantinedPhone = nextPhone();
    const quarantinedMember = await joinAdult(s, quarantinedPhone, "Quarantined", "ntwrk", 32);
    await s.accounts.recordSafetyQuarantine(quarantinedMember.personId, "urgent_report:test", "ntwrk", null, clock.now());
    // (d) minor (age 16 on friendship)
    const minorPhone = nextPhone();
    const minorJoin = await s.accounts.join(APPS.friendship, { e164: minorPhone, personId: null }, {
      firstName: "Teen",
      age: 16,
      homeCity: "nyc",
      consent: { sms: true, wording: APPS.friendship.consent.text },
    });
    expect(minorJoin.ok).toBe(true);

    // 1. Pre-join stats for a newcomer: should report 2 active members, NOT 6!
    const newcomer = nextPhone();
    await sendText(s, clock, newcomer, "hi");
    await sendText(s, clock, newcomer, "how many people are in the network?");
    const preJoinReply = directs.filter(d => d.to === newcomer).at(-1)?.body ?? "";
    expect(preJoinReply).toContain("2 active members");
    expect(preJoinReply).not.toContain("6 active members");

    // 2. In-thread stats for Alice: should report 2 overall and 2 in New York, NOT 6!
    expect(await sendText(s, clock, alicePhone, "how many people are in NYC?")).toBe("handled");
    const aliceReply = (await sql<{ body: string }[]>`
      select body from network.messages where member_id = ${alice.memberId} and direction = 'outbound' order by ts desc, id desc limit 1
    `)[0]?.body ?? "";
    expect(aliceReply).toContain("2 active members overall, including 2 in New York");

    // 3. Quarantined member should NOT receive live member counts via qaCmd
    await sendText(s, clock, quarantinedPhone, "how many people are in NYC?");
    const quarantinedMsgs = (await sql<{ body: string }[]>`
      select body from network.messages where member_id = ${quarantinedMember.memberId} and direction = 'outbound' order by ts desc, id desc
    `).map(r => r.body);
    expect(quarantinedMsgs.some(b => b.includes("active members overall"))).toBe(false);
  }, T);
});
