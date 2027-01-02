import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { MINUTE, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { signBlooioPayload } from "../../blooio/src/blooio/webhook.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { TURN_PATH, type TurnRequest, type TurnResponse } from "../../core/src/svc/contract.ts";
import { dropTestDb, pgAvailable, testDb } from "../../db/test/pg.ts";
import { APPS, type AppId } from "../../platform/src/apps.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { savedProfileText } from "../service/profile-read.ts";
import { NetworkService, WEBHOOK_PATH } from "../service/service.ts";

const T = 180_000;
const START = Date.UTC(2026, 11, 22, 6, 0, 0);
const SECRET = "whsec_membership_reply_minor_db";
const TURN_SECRET = "turn_secret_membership_reply_minor_db";

let url: string;
let sql: SQL;
let phoneSeq = 0;
let evt = 0;
const nextPhone = () => `+1917555${String(8100 + ++phoneSeq).padStart(4, "0")}`;
const open: NetworkService[] = [];

function createService(clock: SimClock, instance = "mr-minor-db") {
  const directs: { app: string; to: string; body: string }[] = [];
  const s = new NetworkService({
    url,
    clock,
    instance,
    photoStorage: null,
    log: () => {},
    env: { PLATFORM_ENV: "dev", NETWORK_ALLOW_MINORS: "0", CLEF_RATINGS: "off", SERVICE_TURN_SECRET: TURN_SECRET },
    networks: [
      { id: "ntwrk:nyc", matchingEnabled: false },
      { id: "friendship:nyc", matchingEnabled: true },
      { id: "love:nyc", matchingEnabled: true },
      { id: "career:nyc", matchingEnabled: true },
    ],
    devMatching: ["friendship:nyc", "love:nyc", "career:nyc"],
    tokens: "admin:adm-tok,safety:safe-tok",
    webhookSecret: SECRET,
    network: { seed: 3 },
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

async function postSigned(s: NetworkService, clock: SimClock, from: string, text: string): Promise<TurnResponse> {
  const n = ++evt;
  const id = `turn_${n}`;
  const payload: TurnRequest = {
    messageId: id,
    channel: "blooio",
    from,
    to: null,
    text,
    transport: "imessage",
    receivedAt: clock.now(),
  };
  const raw = JSON.stringify(payload);
  const headers = await svcSign(TURN_SECRET, { method: "POST", path: TURN_PATH, id, body: raw, nowS: Math.floor(clock.now() / 1000) });
  const res = await s.fetch(new Request(`http://127.0.0.1${TURN_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: raw,
  }));
  expect(res.status).toBe(200);
  clock.advance(MINUTE);
  return res.json() as Promise<TurnResponse>;
}

async function memberRow(app: AppId, e164: string) {
  const [row] = await sql<{ id: string; person_id: string }[]>`
    select m.id, m.person_id from network.members m
    join platform.phone_identities ph on ph.person_id = m.person_id
    where m.app_id = ${app} and ph.e164 = ${e164}
  `;
  return row;
}

async function outboundBodies(memberId: string) {
  const rows = await sql<{ body: string }[]>`
    select body from network.messages
    where member_id = ${memberId} and direction = 'outbound'
    order by ts asc, id asc
  `;
  return rows.map(r => r.body);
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

describe("savedProfileText minor redaction unit check", () => {
  test("savedProfileText redacts Dealbreakers and Google connection for minors and hideAdultFields", () => {
    const membership = {
      app: "ntwrk" as const,
      personId: "00000000-0000-0000-0000-000000000001",
      memberId: "ntwrk_minor_1",
      state: "active" as const,
      review: null,
      firstName: "Sam",
      profile: { homeCity: "nyc", dealbreakers: ["no smokers", "loud clubs"], interests: ["hiking"] },
      joinedAt: START,
      leftAt: null,
    };
    const minorText = savedProfileText(APPS.ntwrk, membership, 16, { googleConnected: true });
    expect(minorText).not.toContain("Dealbreakers");
    expect(minorText).not.toContain("no smokers");
    expect(minorText).not.toContain("Google: connected");
    expect(minorText).toContain("Interests: hiking");

    const hiddenText = savedProfileText(APPS.ntwrk, membership, 25, { googleConnected: true, hideAdultFields: true });
    expect(hiddenText).not.toContain("Dealbreakers");
    expect(hiddenText).not.toContain("Google: connected");

    const adultText = savedProfileText(APPS.ntwrk, membership, 25, { googleConnected: true });
    expect(adultText).toContain("Dealbreakers: no smokers, loud clubs");
    expect(adultText).toContain("Google: connected");
  });
});

describe.skipIf(!pgAvailable)("membershipReply minor/safety/waitlist guards and ageLowered dealbreaker purge (Postgres)", () => {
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

  test("membershipReply blocks adult dating/work/connect prompts for minor-signal, safety-quarantined, and waitlistCity members", async () => {
    const clock = new SimClock(START);
    const { s } = createService(clock, "mr-guards");
    await s.start();

    // 1. Open minor signal + pending looking_for: "what do all three do?" and "skip" must NEVER pitch dating/work/dealbreakers/connect
    const minorSigPhone = nextPhone();
    await postSigned(s, clock, minorSigPhone, "hi");
    await postSigned(s, clock, minorSigPhone, "Casey, 1995, 10012");
    const minorSigMember = (await memberRow("ntwrk", minorSigPhone))!;
    await sql`insert into platform.person_minor_signals (person_id, at) values (${minorSigMember.person_id}::uuid, ${new Date(clock.now())}) on conflict (person_id) do nothing`;

    const choiceTurn = await postSigned(s, clock, minorSigPhone, "what do all three do?");
    const choiceReply = choiceTurn.outcome === "handled" ? (choiceTurn.replies[0] ?? "") : "";
    expect(choiceReply).toContain("Friends is for shared activities");
    expect(choiceReply).not.toMatch(/\bdating\b|\bwork\b|\/connect/i);

    const skipTurn = await postSigned(s, clock, minorSigPhone, "skip");
    const skipReply = skipTurn.outcome === "handled" ? (skipTurn.replies[0] ?? "") : "";
    expect(skipReply).not.toMatch(/\bdating\b|\bwork\b|dealbreakers|\/connect/i);
    expect(skipReply).toContain("friends later");

    // 2. Safety-quarantined member asking choice/status via signed turn must NOT receive live-intros or /connect membershipReply
    const quarPhone = nextPhone();
    await postSigned(s, clock, quarPhone, "hi");
    await postSigned(s, clock, quarPhone, "Morgan, 1994, 10012");
    const quarMember = (await memberRow("ntwrk", quarPhone))!;
    await s.accounts.recordSafetyQuarantine(quarMember.person_id, "urgent_report:test", "ntwrk", null, clock.now());

    const quarChoice = await postSigned(s, clock, quarPhone, "what do all three do?");
    const quarStatus = await postSigned(s, clock, quarPhone, "is matching live?");
    const quarReplies = [
      ...(quarChoice.outcome === "handled" ? quarChoice.replies : []),
      ...(quarStatus.outcome === "handled" ? quarStatus.replies : []),
    ];
    expect(quarReplies.some(b => /\/connect|\bdating\b|\bwork\b|Introductions are open/i.test(b))).toBe(false);

    // 3. Waitlist-only member (Berlin) while NYC matching is live must NOT be told intros are open in their area
    const waitlistPhone = nextPhone();
    await postSigned(s, clock, waitlistPhone, "hi");
    await postSigned(s, clock, waitlistPhone, "Konstantin, 1990, Berlin");

    const statusTurn = await postSigned(s, clock, waitlistPhone, "is matching live?");
    const statusReply = statusTurn.outcome === "handled" ? (statusTurn.replies[0] ?? "") : "";
    expect(statusReply).not.toContain("Introductions are open in your area");
    expect(statusReply).toContain("New introductions are paused here");
  }, T);

  test("ageLowered purges dealbreakers from memberships.profile and network.facets, and SHOW MY NETWORK PROFILE redacts adult fields for minors/minor-signal", async () => {
    const clock = new SimClock(START);
    const { s } = createService(clock, "age-lowered-db");
    await s.start();

    const phone = nextPhone();
    expect(await sendText(s, clock, phone, "hi")).toBe("join_asked");
    expect(await sendText(s, clock, phone, "Jordan, 1996, 10012")).toBe("joined");
    const member = (await memberRow("ntwrk", phone))!;
    const person = (await s.accounts.personFor(phone))!;

    // Save dealbreakers as an adult (note: no lanesPreferences present on profile)
    expect(await sendText(s, clock, phone, "Dealbreakers: no smokers, loud clubs")).toBe("handled");
    expect((await profileOf(person.id, "ntwrk")).dealbreakers).toEqual(["no smokers", "loud clubs"]);
    expect(await dealbreakerFacets("ntwrk", member.id)).toEqual(["loud clubs", "no smokers"]);

    // Attach a connected Google source and a duplicate redLine / untagged boundary facet carrying the same text
    await sql`
      insert into platform.connected_sources (id, person_id, provider, scopes, sync_mode, status, created_at, updated_at)
      values (${randomUUID()}::uuid, ${person.id}::uuid, 'google', array['gmail.readonly'], 'manual_once', 'connected', ${new Date(clock.now())}, ${new Date(clock.now())})
    `;
    const curMembership = (await s.people.getMembership(person.id, "ntwrk"))!;
    await s.people.putMembership({
      ...curMembership,
      profile: { ...curMembership.profile, redLines: ["no smokers", "late night bars"] },
    });
    await sql.begin(async tx => {
      await tx`select set_config('app.app_id', 'ntwrk', true)`;
      await tx`
        insert into network.facets (id, app_id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from, observed_at)
        values (${`f_untagged_${randomUUID()}`}, 'ntwrk', ${member.id}, 'boundary', 'no smokers', array[]::text[], 'agent_private', 'said', 'shared_profile', 1.0, 'confirmed', ${new Date(clock.now())}, ${new Date(clock.now())})
      `;
    });

    // 0. If minorSignalOpen lookup fails, ShowOwnProfile must fail closed and hide adult fields
    const origMinorSignalOpen = s.people.minorSignalOpen.bind(s.people);
    (s.people as { minorSignalOpen: typeof s.people.minorSignalOpen }).minorSignalOpen = async () => {
      throw new Error("minor_signal_lookup_failed");
    };
    try {
      expect(await sendText(s, clock, phone, "SHOW MY NETWORK PROFILE")).toBe("handled");
    } finally {
      (s.people as { minorSignalOpen: typeof s.people.minorSignalOpen }).minorSignalOpen = origMinorSignalOpen;
    }
    const failClosedProf = (await outboundBodies(member.id)).at(-1)!;
    expect(failClosedProf).not.toContain("Dealbreakers");
    expect(failClosedProf).not.toContain("Red lines");
    expect(failClosedProf).not.toContain("no smokers");
    expect(failClosedProf).not.toContain("late night bars");
    expect(failClosedProf).not.toContain("Google: connected");

    // 1. With open minor signal, SHOW MY NETWORK PROFILE must hide Dealbreakers, Red lines, and Google: connected
    await sql`insert into platform.person_minor_signals (person_id, at) values (${person.id}::uuid, ${new Date(clock.now())}) on conflict (person_id) do nothing`;
    expect(await sendText(s, clock, phone, "SHOW MY NETWORK PROFILE")).toBe("handled");
    const minorSigProf = (await outboundBodies(member.id)).at(-1)!;
    expect(minorSigProf).not.toContain("Dealbreakers");
    expect(minorSigProf).not.toContain("Red lines");
    expect(minorSigProf).not.toContain("no smokers");
    expect(minorSigProf).not.toContain("late night bars");
    expect(minorSigProf).not.toContain("Google: connected");

    // 2. Lower age to 16 via recordAge -> triggers onAgeLowered -> must purge dealbreakers from profile AND network.facets
    await sql`delete from platform.person_minor_signals where person_id = ${person.id}::uuid`;
    await s.accounts.recordAge(phone, person, 16);

    expect((await profileOf(person.id, "ntwrk")).dealbreakers).toBeUndefined();
    expect(await dealbreakerFacets("ntwrk", member.id)).toEqual([]);

    expect(await sendText(s, clock, phone, "SHOW MY NETWORK PROFILE")).toBe("handled");
    const minorProf = (await outboundBodies(member.id)).at(-1)!;
    expect(minorProf).not.toContain("Dealbreakers");
    expect(minorProf).not.toContain("Red lines");
    expect(minorProf).not.toContain("no smokers");
    expect(minorProf).not.toContain("late night bars");
    expect(minorProf).not.toContain("Google: connected");
  }, T);
});
