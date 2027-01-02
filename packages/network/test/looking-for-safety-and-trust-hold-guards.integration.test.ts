import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { MINUTE, SimClock, type MemberId } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { signBlooioPayload } from "../../blooio/src/blooio/webhook.ts";
import { dropTestDb, pgAvailable, testDb } from "../../db/test/pg.ts";
import { APPS } from "../../platform/src/apps.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService, WEBHOOK_PATH } from "../service/service.ts";
import { Mini } from "./mini.ts";

const T = 180_000;
const START = Date.UTC(2026, 10, 22, 17);
const SECRET = "whsec_looking_for_guards";

describe("ConsentNetwork agentStandingChange and claimAgentChange safety/trust-hold guards", () => {
  test("refuses standing changes when member is on trust hold, pending report hold, or has minorSignal on resume", async () => {
    const climber = { id: "a", name: "Alice Able", age: 30, interests: ["climbing"] };
    const belayer = { id: "b", name: "Boris Bell", age: 32, interests: ["climbing"], skills: ["climbing_belay"], shareable: true };
    const x = new Mini([climber, belayer], { seed: 1, onboardingRequests: false });
    await x.onboard("a", "b");
    await x.say("a", "Find me a climbing partner.");
    const initial = x.net.standingView("a");
    expect(initial.entries).toHaveLength(1);
    const ref = initial.entries[0]!.ref;

    // 1. Trust hold blocks both agentStandingChange and claimAgentChange.
    const rec = x.net.trust.get("a");
    rec.score = 6;
    rec.level = "hold";
    expect(x.net.agentStandingChange("a", ref, "pause", true, "grant:trust-hold")).toEqual({ kind: "refused", reason: "closed" });
    expect(x.net.claimAgentChange("a", "pause")).toBe(false);
    expect(x.net.standingView("a").entries[0]!.status).toBe("active");

    // Lift trust hold -> clean state again.
    expect(x.net.trust.lift("a", x.clock.now())).toBe(true);

    // 2. Pending urgent report hold from someone who met them blocks both.
    const snap = x.net.exportState();
    snap.reports = [
      ...(snap.reports ?? []),
      {
        id: "rp_hold_1",
        kind: "harassment",
        reporterId: "b",
        subjectId: "a",
        at: x.clock.now(),
        status: "open",
        source: "message",
        met: true,
      },
    ];
    x.net.importState(snap);
    expect(x.net.agentStandingChange("a", ref, "pause", true, "grant:report-hold")).toEqual({ kind: "refused", reason: "closed" });
    expect(x.net.claimAgentChange("a", "pause")).toBe(false);
    expect(x.net.standingView("a").entries[0]!.status).toBe("active");

    // Clear report -> pause succeeds, then engine-level minorSignal blocks resume even if caller passed adult=true.
    const cleared = x.net.exportState();
    cleared.reports = [];
    x.net.importState(cleared);
    const paused = x.net.agentStandingChange("a", ref, "pause", true, "grant:ok-pause");
    expect(paused.kind).toBe("applied");
    expect(x.net.standingView("a").entries[0]!.status).toBe("paused");

    const member = x.net.memberList().find(m => m.id === "a")!;
    member.minorSignal = true;
    expect(x.net.agentStandingChange("a", ref, "resume", true, "grant:minor-sig")).toEqual({ kind: "refused", reason: "adults_only" });
    expect(x.net.standingView("a").entries[0]!.status).toBe("paused");
  });
});

let url: string;
let sql: SQL;
let seq = 0;
let evt = 0;
const nextPhone = () => `+1917555${String(7100 + ++seq).padStart(4, "0")}`;
const open: NetworkService[] = [];

function createService(clock: SimClock, instance = "looking-for-guards") {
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

describe.skipIf(!pgAvailable)("NetworkService lookingFor and changeLookingFor safety, trust-hold, and atomic minor-signal guards (Postgres)", () => {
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
    if (url) await dropTestDb();
  });

  test("enforces safety quarantine, staff safety hold, engine trust hold, and transactional minor-signal checks", async () => {
    const clock = new SimClock(START);
    const { s, directs } = createService(clock);
    await s.start();
    const phone = nextPhone();
    const joined = await s.accounts.join(APPS.ntwrk, { e164: phone, personId: null }, {
      firstName: "Maya",
      age: 29,
      homeCity: "nyc",
      consent: { sms: true, wording: APPS.ntwrk.consent.text },
    });
    expect(joined.ok).toBe(true);
    if (!joined.ok) throw new Error(joined.error);
    const { personId, memberId } = joined.membership;

    await sendText(s, clock, phone, "Find me a climbing partner.");
    const baseline = await s.lookingFor(personId, "ntwrk", phone);
    expect(baseline).toBeDefined();
    expect(baseline!.entries.length).toBeGreaterThanOrEqual(1);
    const ref = baseline!.entries[0]!.ref;

    // 1. Active safety quarantine blocks both lookingFor and changeLookingFor.
    await sql`
      insert into platform.person_safety_quarantine (person_id, reason, origin_app, active, created_at)
      values (${personId}, 'safety_review', 'ntwrk', true, ${clock.now()})
    `;
    const beforeQuarantineSms = directs.length;
    expect(await s.lookingFor(personId, "ntwrk", phone)).toBeUndefined();
    expect(await s.changeLookingFor(personId, "ntwrk", phone, "grant_q", ref, "pause")).toEqual({ kind: "refused", reason: "closed" });
    expect(directs.length).toBe(beforeQuarantineSms);
    await sql`delete from platform.person_safety_quarantine where person_id = ${personId}`;

    // 2. Active staff safety hold blocks both lookingFor and changeLookingFor.
    await sql`
      insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at)
      values (${personId}::uuid, null, ${randomUUID()}::uuid, ${new Date(clock.now())})
    `;
    const beforeStaffHoldSms = directs.length;
    expect(await s.lookingFor(personId, "ntwrk", phone)).toBeUndefined();
    expect(await s.changeLookingFor(personId, "ntwrk", phone, "grant_sh", ref, "pause")).toEqual({ kind: "refused", reason: "closed" });
    expect(directs.length).toBe(beforeStaffHoldSms);
    await sql`delete from platform.staff_safety_holds where person_id = ${personId}::uuid`;

    // 3. Engine trust hold blocks both lookingFor and changeLookingFor.
    const rt = await s.runtimeOfMember("ntwrk", memberId);
    expect(rt).toBeDefined();
    await rt!.unitOfWork(n => {
      const r = n.trust.get(memberId as MemberId);
      r.score = 6;
      r.level = "hold";
    });
    const beforeTrustHoldSms = directs.length;
    expect(await s.lookingFor(personId, "ntwrk", phone)).toBeUndefined();
    expect(await s.changeLookingFor(personId, "ntwrk", phone, "grant_th", ref, "pause")).toEqual({ kind: "refused", reason: "closed" });
    expect(directs.length).toBe(beforeTrustHoldSms);

    await rt!.unitOfWork(n => {
      n.trust.lift(memberId as MemberId, clock.now());
    });

    // 4. Pause succeeds when clean, then atomic minor-signal check inside memberCommand blocks resume even under TOCTOU.
    const paused = await s.changeLookingFor(personId, "ntwrk", phone, "grant_ok", ref, "pause");
    expect(paused.kind).toBe("applied");
    expect((await s.lookingFor(personId, "ntwrk", phone))?.entries.find(e => e.ref === ref)?.status).toBe("paused");

    await sql`
      insert into platform.person_minor_signals (person_id, at)
      values (${personId}::uuid, ${new Date(clock.now())}::timestamptz)
      on conflict (person_id) do nothing
    `;
    // Simulate a TOCTOU race where the pre-unitOfWork minorSignalOpen read returned stale false.
    const origMinorSignalOpen = s.people.minorSignalOpen.bind(s.people);
    (s.people as { minorSignalOpen: typeof s.people.minorSignalOpen }).minorSignalOpen = async () => false;
    try {
      const resumed = await s.changeLookingFor(personId, "ntwrk", phone, "grant_race", ref, "resume");
      expect(resumed).toEqual({ kind: "refused", reason: "adults_only" });
    } finally {
      (s.people as { minorSignalOpen: typeof s.people.minorSignalOpen }).minorSignalOpen = origMinorSignalOpen;
    }
    expect((await s.lookingFor(personId, "ntwrk", phone))?.entries.find(e => e.ref === ref)?.status).toBe("paused");
  }, T);
});
