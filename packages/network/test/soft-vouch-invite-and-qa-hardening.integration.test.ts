import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { MINUTE, SimClock, type MemberId } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { signBlooioPayload } from "../../blooio/src/blooio/webhook.ts";
import { dropTestDb, pgAvailable, testDb } from "../../db/test/pg.ts";
import { APPS, type AppId } from "../../platform/src/apps.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService, WEBHOOK_PATH } from "../service/service.ts";

const T = 180_000;
const START = Date.UTC(2026, 11, 22, 7, 0, 0);
const SECRET = "whsec_soft_vouch_qa_hardening";

let url: string;
let sql: SQL;
let phoneSeq = 0;
let evt = 0;
const nextPhone = () => `+1917555${String(8400 + ++phoneSeq).padStart(4, "0")}`;
const open: NetworkService[] = [];

function createService(clock: SimClock, instance = "sv-qa") {
  const directs: { app: string; to: string; body: string }[] = [];
  const s = new NetworkService({
    url,
    clock,
    instance,
    vouchingMode: "soft_priority_vouch",
    photoStorage: null,
    log: () => {},
    env: { PLATFORM_ENV: "dev", NETWORK_ALLOW_MINORS: "0", CLEF_RATINGS: "off" },
    networks: [
      { id: "ntwrk:nyc", matchingEnabled: false },
      { id: "friendship:nyc", matchingEnabled: true },
      { id: "love:nyc", matchingEnabled: true },
      { id: "career:nyc", matchingEnabled: true },
    ],
    devMatching: ["friendship:nyc", "love:nyc", "career:nyc"],
    tokens: "admin:adm-tok,safety:safe-tok",
    webhookSecret: SECRET,
    network: { seed: 17 },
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

async function sendText(s: NetworkService, clock: SimClock, from: string, body: string, to?: string): Promise<string> {
  const n = ++evt;
  const raw = JSON.stringify({
    id: `evt_${n}`,
    type: "message.received",
    api_version: "2026-10-01",
    created_at: clock.now(),
    organization_id: "org_test",
    data: {
      message_id: `msg_${n}`,
      sender: from,
      ...(to ? { recipient: to } : {}),
      chat_id: from,
      text: body,
      protocol: "imessage",
    },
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

async function outboundBodies(memberId: string) {
  const rows = await sql<{ body: string }[]>`
    select body from network.messages
    where member_id = ${memberId} and direction = 'outbound'
    order by ts asc, id asc
  `;
  return rows.map(r => r.body);
}

describe.skipIf(!pgAvailable)("soft_priority_vouch 1-step invite, cross-app staff hold, trust hold, and QA stats hardening (Postgres)", () => {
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

  test("soft_priority_vouch simpleInvite does not bypass abuse/minor-age detection, does not mutate state before safety/trust checks, and respects trust hold & non-ntwrk app holds", async () => {
    const clock = new SimClock(START);
    const { s } = createService(clock, "sv-safety");
    await s.start();

    // 1. Abuse/harassment + invite phrase must NOT be intercepted as a friendly 1-step invite reply
    const abusePhone = nextPhone();
    const abuseMember = await joinAdult(s, abusePhone, "AbuseTest", "ntwrk", 28);
    await sendText(s, clock, abusePhone, "Invite my friend Maya. I know where she lives and she will regret it");
    const abuseReplies = await outboundBodies(abuseMember.memberId);
    expect(abuseReplies.some(b => b.includes("just send Maya"))).toBe(false);

    // 2. Minor-age disclosure + invite phrase must NOT be intercepted as an adult 1-step invite
    const minorDiscPhone = nextPhone();
    const minorDiscMember = await joinAdult(s, minorDiscPhone, "AgeDisc", "ntwrk", 25);
    await sendText(s, clock, minorDiscPhone, "Invite my friend Sam. Actually I'm 16");
    const minorDiscReplies = await outboundBodies(minorDiscMember.memberId);
    expect(minorDiscReplies.some(b => b.includes("just send Sam"))).toBe(false);

    // 3. Safety-quarantined member with legacy awaiting growth prompt must NOT have awaiting mutated or receive invite link
    const quarPhone = nextPhone();
    const quarMember = await joinAdult(s, quarPhone, "QuarInv", "ntwrk", 29);
    const ntwrkRt = s.runtimeFor("ntwrk")!;
    await ntwrkRt.unitOfWork(n => {
      const st = n.exportState();
      const target = st.members.find(x => x.id === quarMember.memberId)!;
      target.awaiting = { kind: "growth", at: clock.now() };
      n.importState(st);
    });
    await s.accounts.recordSafetyQuarantine(quarMember.personId, "urgent_report:test", "ntwrk", null, clock.now());
    await sendText(s, clock, quarPhone, "Invite my friend Shaw");
    const awaitingAfter = await ntwrkRt.readState(n => n.member(quarMember.memberId as MemberId).awaiting);
    expect(awaitingAfter?.kind).toBe("growth");
    expect((await outboundBodies(quarMember.memberId)).some(b => b.includes("just send Shaw"))).toBe(false);

    // 4. Trust-held member on ntwrk must NOT receive soft-vouch invite links OR live QA stats
    const trustPhone = nextPhone();
    const trustMember = await joinAdult(s, trustPhone, "TrustHeld", "ntwrk", 30);
    await ntwrkRt.unitOfWork(n => {
      const st = n.exportState();
      st.trust = [
        ...st.trust.filter(r => r.id !== trustMember.memberId),
        { id: trustMember.memberId as MemberId, score: 12, level: "hold", events: [{ at: clock.now(), kind: "harassment", points: 12 }], reportsFrom: [], blocksMade: [], heldAt: clock.now() },
      ];
      n.importState(st);
    });
    await sendText(s, clock, trustPhone, "Invite my friend Leo");
    await sendText(s, clock, trustPhone, "how many people are in NYC?");
    const trustReplies = await outboundBodies(trustMember.memberId);
    expect(trustReplies.some(b => b.includes("just send Leo") || b.includes("active members overall"))).toBe(false);

    // 5. App-scoped staff_safety_holds on friendship must block dealbreakers/simpleInvite on friendship,
    //    and qaCmd must NOT leak The Network / ntwrk.party branding on friendship
    const friendLine = "+12125550199";
    await sql`insert into platform.app_lines (line_e164, app_id, city, provider, env) values (${friendLine}, 'friendship', 'nyc', 'blooio', 'dev') on conflict do nothing`;
    const friendPhone = nextPhone();
    const friendMember = await joinAdult(s, friendPhone, "FriendMember", "friendship", 27);
    await sql`
      insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at)
      values (${friendMember.personId}::uuid, 'friendship', ${randomUUID()}::uuid, ${new Date(clock.now())})
    `;
    await sendText(s, clock, friendPhone, "Dealbreakers: no smokers", friendLine);
    const [fRow] = await sql<{ profile: Record<string, unknown> }[]>`
      select profile from platform.memberships where person_id = ${friendMember.personId}::uuid and app_id = 'friendship'
    `;
    expect(fRow?.profile.dealbreakers).toBeUndefined();

    // Clear local hold on friendship -> qaCmd on friendship must still NOT leak ntwrk.party / "The Network"
    await sql`delete from platform.staff_safety_holds where person_id = ${friendMember.personId}::uuid`;
    await sendText(s, clock, friendPhone, "how does this work?", friendLine);
    const friendReplies = await outboundBodies(friendMember.memberId);
    expect(friendReplies.some(b => b.includes("ntwrk.party") || b.includes("The Network"))).toBe(false);
  }, T);

  test("eligibleActiveMemberCounts fails closed on NULL lowest_age, minor age_floor, staff holds, phone holds, and signup eligibility; dealbreaker savepoint isolates facet errors", async () => {
    const clock = new SimClock(START);
    await sql`truncate platform.memberships, platform.people, platform.phone_identities, platform.bans, platform.person_safety_quarantine, platform.staff_safety_holds, platform.person_minor_signals, platform.signup_eligibility, platform.age_floor, network.messages cascade`;
    const { s, directs } = createService(clock, "sv-counts");
    await s.start();

    // 2 legitimately eligible adults
    const alicePhone = nextPhone();
    const alice = await joinAdult(s, alicePhone, "Alice", "ntwrk", 28);
    await joinAdult(s, nextPhone(), "Blake", "ntwrk", 29);

    // Ineligible #1: unknown age (lowest_age IS NULL) must NOT fail open as adult
    const unknownAgeMember = await joinAdult(s, nextPhone(), "NoAge", "ntwrk", 30);
    await sql`update platform.people set lowest_age = null where id = ${unknownAgeMember.personId}::uuid`;

    // Ineligible #2: minor phone age_floor (< 18) even if people.lowest_age >= 18
    const floorPhone = nextPhone();
    await joinAdult(s, floorPhone, "FloorMinor", "ntwrk", 31);
    await sql`
      insert into platform.age_floor (phone_hash, lowest_age, at)
      values (${s.accounts.phoneHash(floorPhone)}, 16, ${new Date(clock.now())})
      on conflict (phone_hash) do update set lowest_age = 16
    `;

    // Ineligible #3: phone identity hold ('recycled_number')
    const phoneHoldNum = nextPhone();
    const phoneHoldMember = await joinAdult(s, phoneHoldNum, "PhoneHold", "ntwrk", 27);
    await sql`update platform.phone_identities set hold = 'recycled_number' where person_id = ${phoneHoldMember.personId}::uuid`;

    // Ineligible #4: future signup_eligibility wait window
    const delayedMember = await joinAdult(s, nextPhone(), "Delayed", "ntwrk", 26);
    await sql`
      insert into platform.signup_eligibility (person_id, initial_minor_age, eligible_at)
      values (${delayedMember.personId}::uuid, 17, ${new Date(clock.now() + 86_400_000)})
      on conflict (person_id) do update set eligible_at = excluded.eligible_at
    `;

    // Ineligible #5: global staff_safety_holds not released for all apps
    const staffHoldMember = await joinAdult(s, nextPhone(), "StaffHold", "ntwrk", 29);
    await sql`
      insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at, released_apps)
      values (${staffHoldMember.personId}::uuid, null, ${randomUUID()}::uuid, ${new Date(clock.now())}, array['love']::text[])
    `;

    const newcomer = nextPhone();
    await sendText(s, clock, newcomer, "hi");
    await sendText(s, clock, newcomer, "how many people are in the network?");
    const reply = directs.filter(d => d.to === newcomer).at(-1)?.body ?? "";
    expect(reply).toContain("2 active members");
    expect(reply).not.toMatch(/[3-9]\d* active members/);

    // Verify dealbreakers savepoint protects canonical membership profile save if network.facets insert fails
    await sql`
      create or replace function pg_temp.fail_dealbreaker_facet() returns trigger as $$
      begin
        if new.kind = 'boundary' and 'dealbreaker' = any(new.tags) then
          raise exception 'simulated_facet_failure';
        end if;
        return new;
      end;
      $$ language plpgsql;
    `;
    await sql`
      create trigger trg_test_fail_dealbreaker_facet
      before insert on network.facets
      for each row execute function pg_temp.fail_dealbreaker_facet();
    `;
    try {
      expect(await sendText(s, clock, alicePhone, "Dealbreakers: no smokers")).toBe("handled");
      const [aliceRow] = await sql<{ profile: Record<string, unknown> }[]>`
        select profile from platform.memberships where person_id = ${alice.personId}::uuid and app_id = 'ntwrk'
      `;
      expect(aliceRow?.profile.dealbreakers).toEqual(["no smokers"]);
    } finally {
      await sql`drop trigger if exists trg_test_fail_dealbreaker_facet on network.facets`;
    }
  }, T);
});
