import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { DAY, HOUR, SimClock } from "@thenetwork/core";
import { dropDb, dropTestDb, migratedDb, pgAvailable, testDb } from "../../db/test/pg.ts";
import { signBlooioPayload } from "../../blooio/src/blooio/webhook.ts";
import type { SendRequest } from "../../blooio/src/types.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { APPS } from "../../platform/src/apps.ts";
import { BlooioAdapter, DryRunAdapter, quietProactiveSilencesQueued } from "../service/channel.ts";
import { NetworkService, WEBHOOK_PATH } from "../service/service.ts";
import { Mini } from "./mini.ts";

const T = 300_000;
const SECRET = "whsec_quiet_proactive_test";

describe("quietProactive match-only outbound lockdown (ConsentNetwork)", () => {
  test("silences all unsolicited non-match background pings and drops every legacy deferred non-match kind", async () => {
    const w = new Mini(
      [
        { id: "a", name: "Alex Park", age: 29, area: "Williamsburg", interests: ["climbing", "coffee"] },
        { id: "b", name: "Blake Chen", age: 30, area: "Greenpoint", interests: ["climbing", "coffee"] },
        { id: "c", name: "Casey Liu", age: 31, area: "SoHo", interests: ["climbing", "coffee"] },
      ],
      {
        quietProactive: true,
        growth: true,
        plans: true,
        matchingEnabled: true,
        maxNewPerDay: 0, // no new real 1-on-1 matches from engine run, so ONLY unsolicited nags could fire
      },
    );
    w.net.init({ ...w.ctx(), invite: (_inviter, first) => first.toLowerCase() });
    await w.onboard("a", "b", "c");
    expect(w.net.quietProactiveEnabled()).toBe(true);

    // Enable weekly check-in, silence re-engagement conditions, interruption survey, and inject every legacy deferred non-match type.
    const internal = w.net as unknown as {
      members: Map<string, {
        weekly?: boolean;
        onlyWhenAsked?: boolean;
        lastInbound: number;
        lastAskAt?: number;
        heldHighAt?: number;
        msgsIn: number;
        joinedAt: number;
        lastGrowthAsk: number;
        interruptionSurvey?: { opportunityId: string; answeredAt: number };
      }>;
      deferred: Array<{ memberId: string; body: string; meta: Record<string, unknown>; kind: string; o: Record<string, unknown> }>;
      sendAsks: (asks: Array<{ id: string; memberId: string; reason: string; question: string }>, now: number) => void;
      sendEmptyIntentNotices: (intents: unknown[], results: unknown[], now: number) => void;
      growthAsk: (m: unknown, body: string, kind: string) => string;
    };
    const ma = internal.members.get("a")!;
    ma.weekly = true;
    ma.onlyWhenAsked = true;
    ma.lastInbound = w.clock.now() - 40 * DAY;
    ma.heldHighAt = w.clock.now();
    ma.msgsIn = 10;
    ma.joinedAt = w.clock.now() - 20 * DAY;
    ma.lastGrowthAsk = 0;
    ma.interruptionSurvey = { opportunityId: "opp_fake", answeredAt: w.clock.now() - 2 * DAY };

    internal.deferred.push(
      { memberId: "a", body: "What's your zip code or neighborhood?", meta: { type: "question" }, kind: "interview", o: { hook: { t: "ask", reason: "area", engineQuestion: true } } },
      { memberId: "a", body: "Who else should be here?", meta: { type: "growth_ask" }, kind: "growth", o: { hook: { t: "growth", kind: "plain" } } },
      { memberId: "a", body: "Still around?", meta: { type: "question", proactive: true, reengagement: true }, kind: "reengage", o: { hook: { t: "reengage" } } },
      { memberId: "a", body: "What's your week looking like?", meta: { type: "checkin", checkIn: true }, kind: "checkin", o: { hook: { t: "checkin" } } },
      { memberId: "a", body: "Was that invitation worth a text?", meta: { type: "question" }, kind: "worthwhile", o: {} },
      { memberId: "a", body: "Still want me looking?", meta: { type: "question", proactive: true }, kind: "info", o: { hook: { t: "standing_renewal", key: "learned:d1", deadline: w.clock.now() + DAY } } },
      { memberId: "a", body: "No match yet — tell me more", meta: { type: "info" }, kind: "info", o: { hook: { t: "empty_intent", intentId: "i1", statedAt: w.clock.now(), searchDay: "2026-10-06", reason: "no_candidates" } } },
      { memberId: "a", body: "Want to make this a regular crew?", meta: { type: "crew_offer" }, kind: "info", o: { hook: { t: "crew_offer", crewId: "crew1" } } },
      { memberId: "a", body: "Your crew is set!", meta: { type: "info" }, kind: "info", o: { hook: { t: "crew_formed", crewId: "crew1" } } },
      { memberId: "a", body: "Group table Thursday?", meta: { type: "plan_probe", proactive: true }, kind: "probe", o: { hook: { t: "plan_probe", oppId: "opp1", id: "a" } } },
      { memberId: "a", body: "", meta: { type: "info" }, kind: "invite_notice", o: { hook: { t: "invite_notice", notice: { inviteeId: "b", at: w.clock.now() } } } },
    );

    const mark = w.mark();
    // Run a full week of ticks (covering Sunday weekly check-in + Monday/Thursday planner & crew sessions + daily runs).
    for (let day = 0; day < 8; day++) {
      w.clock.advance(DAY);
      await w.net.tick(w.clock.now(), undefined, { matching: true, plans: true });
    }
    // Direct calls to sendAsks and growthAsk are also hard-silenced.
    internal.sendAsks([{ id: "ask1", memberId: "b", reason: "area", question: "What neighborhood are you in?" }], w.clock.now());
    expect(internal.growthAsk(internal.members.get("b")!, "Who else should be here?", "after_good_meeting")).toBe("refused");

    expect(internal.deferred).toHaveLength(0);
    expect(w.sent.slice(mark)).toHaveLength(0);
    expect(w.net.plansCounters.plansProposed).toBe(0);
    expect(w.net.plansCounters.crewSessions).toBe(0);
    expect(w.net.counters.growthAsks).toBe(0);
    expect(w.net.counters.reengagements).toBe(0);
    expect(w.net.counters.checkinsSent).toBe(0);
    expect(w.net.counters.asksSent).toBe(0);
  });

  test("keeps invite_notice quiet until the inviter texts, while preserving direct replies and real match intros", async () => {
    const w = new Mini(
      [
        { id: "a", name: "Alex Park", age: 29, area: "Williamsburg", interests: ["climbing", "coffee"], shareable: true },
        { id: "b", name: "Blake Chen", age: 30, area: "Williamsburg", interests: ["climbing", "coffee"], shareable: true },
      ],
      {
        quietProactive: true,
        matchingEnabled: true,
        maxNewPerDay: 5,
      },
    );
    w.net.init({ ...w.ctx(), invite: (_inviter, first) => first.toLowerCase() });
    await w.onboard("a", "b");

    // Joining via referral does NOT send a standalone unsolicited invite_notice text to the inviter.
    w.add({ id: "c", name: "Casey Reed", age: 28, area: "Williamsburg" });
    w.members.find(m => m.id === "c")!.invitedBy = "a";
    const beforeJoin = w.mark();
    expect(w.net.welcomeJoined("c", "a")).toBe(true);
    await w.run(2 * DAY);
    expect(w.to("a", beforeJoin)).toHaveLength(0);

    // Direct reply still works and carries the pending join receipt cleanly.
    const beforeReply = w.mark();
    await w.say("a", "Anything fun near Williamsburg this weekend?");
    const replies = w.to("a", beforeReply);
    expect(replies.length).toBeGreaterThanOrEqual(1);
    expect(replies[0]!.reply).toBe(true);
    expect(replies[0]!.body).toContain("Casey just joined.");

    // Real 1-on-1 match proposals still fire probes and reveals normally when matchingEnabled is true.
    const beforeMatch = w.mark();
    w.net.submitProposal({
      id: "real-match-1",
      kind: "intro",
      participants: ["a", "b"],
      alternates: [],
      objective: "climbing coffee meetup",
      category: "social",
      city: "nyc",
      window: { start: w.clock.now() + DAY, end: w.clock.now() + 7 * DAY },
      score: 0.9,
      components: {
        fit: 0.9, mutualBenefit: 0.9, warmPath: 0.5, novelty: 0.9, timingFit: 0.9,
        activationCost: 0.1, interruptionCost: 0.1, load: 0, repetition: 0, socialRisk: 0, confidence: 0.9,
      },
      exploration: false,
      explanations: { a: "both into climbing", b: "both into climbing" },
      generator: "test",
      createdAt: w.clock.now(),
    });
    await w.run(2 * DAY);
    const probes = w.sent.slice(beforeMatch).filter(m => m.meta.type === "probe");
    expect(probes.length).toBeGreaterThanOrEqual(1);
  });
});

describe.skipIf(!pgAvailable)("quietProactive service-level lockdown (NetworkService)", () => {
  let url = "";
  const open: NetworkService[] = [];

  beforeAll(async () => {
    url = await testDb();
  }, T);

  afterEach(async () => {
    while (open.length) await open.pop()!.close().catch(() => {});
  });

  afterAll(async () => {
    if (url) await dropTestDb();
  });

  let evtSeq = 0;
  async function sendWebhook(s: NetworkService, clock: SimClock, phone: string, text: string) {
    const n = ++evtSeq;
    const raw = JSON.stringify({
      id: `evt_${n}`,
      type: "message.received",
      api_version: "2026-10-01",
      created_at: clock.now(),
      organization_id: "org_test",
      data: { message_id: `msg_${n}`, sender: phone, chat_id: phone, text, protocol: "imessage" },
    });
    const ts = Math.floor(clock.now() / 1000);
    const req = new Request(`http://127.0.0.1${WEBHOOK_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-blooio-signature": signBlooioPayload(SECRET, raw, ts) },
      body: raw,
    });
    const res = await s.fetch(req);
    expect(res.status).toBe(200);
    clock.advance(60_000);
  }

  test("soft_priority_vouch silences readiness coaching, external fallback, autonomous matchmaker, and notify normal digests even when env flags are 1; NETWORK_QUIET_PROACTIVE=0 overrides", async () => {
    const clock = new SimClock(Date.UTC(2026, 11, 22, 16, 0, 0));
    const quietSvc = new NetworkService({
      url,
      clock,
      vouchingMode: "soft_priority_vouch",
      adapter: () => new DryRunAdapter(() => {}),
      networks: [
        { id: "ntwrk:nyc", matchingEnabled: false },
        { id: "friendship:nyc", matchingEnabled: true },
        { id: "love:nyc", matchingEnabled: true },
      ],
      network: { seed: 19 },
      tokens: "admin:adm-tok",
      webhookSecret: SECRET,
      env: {
        PLATFORM_ENV: "dev",
        NETWORK_READINESS_COACHING: "1",
        NETWORK_EXTERNAL_FALLBACK: "1",
        NETWORK_EXTERNAL_MATCHMAKER_AUTONOMOUS: "1",
      },
      log: () => {},
    });
    open.push(quietSvc);
    await quietSvc.start();

    for (const rt of quietSvc.runtimes.values()) {
      expect(rt.net.quietProactiveEnabled()).toBe(true);
    }

    const phone = "+12125550171";
    await sendWebhook(quietSvc, clock, phone, "hi");
    await sendWebhook(quietSvc, clock, phone, "Taylor, 1994, 10001");
    await sendWebhook(quietSvc, clock, phone, "friends");

    // Advance 48h and run full service tick + direct background tick calls: ZERO unsolicited texts.
    clock.advance(48 * HOUR);
    const friendshipRt = quietSvc.runtimeFor("friendship")!;
    const loveRt = quietSvc.runtimeFor("love")!;
    expect(await quietSvc.proactiveReadinessCoachingTick(friendshipRt)).toBe(0);
    expect(await quietSvc.proactiveReadinessCoachingTick(loveRt)).toBe(0);
    expect(await quietSvc.proactiveColdStartFallbackTick(friendshipRt)).toBe(0);
    expect(await quietSvc.sweepCompletedExternalEventInvites(friendshipRt)).toBe(0);
    const mmRes = await quietSvc.runExternalMatchmakerTick({ appIds: ["friendship"], cities: ["nyc"] });
    expect(mmRes.enabled).toBe(false);
    expect(mmRes.ticketsProcessed).toBe(0);

    // Queue a normal (unsolicited) notify inbox item and run notifyTick(): must be held (proactiveAllowed=false).
    const person = await quietSvc.accounts.personFor(phone);
    expect(person).toBeDefined();
    await quietSvc.notify!.add({
      personId: person!.id,
      app: "ntwrk",
      eventType: "shared_external_event_peer",
      subjectId: "ext_peer:test:1",
      urgency: "normal",
      summary: "Another member saved the same event.",
      expiresAt: clock.now() + 7 * DAY,
    }, clock.now());
    clock.advance(4 * HOUR);
    const beforeNotifyCount = await quietSvc.runtimeFor("ntwrk")!.scoped(tx => tx<{ n: number }[]>`
      select count(*)::int as n from network.messages where app_id = 'ntwrk' and direction = 'outbound' and type = 'notify'
    `);
    await quietSvc.notifyTick();
    const afterNotifyCount = await quietSvc.runtimeFor("ntwrk")!.scoped(tx => tx<{ n: number }[]>`
      select count(*)::int as n from network.messages where app_id = 'ntwrk' and direction = 'outbound' and type = 'notify'
    `);
    expect(afterNotifyCount[0]!.n).toBe(beforeNotifyCount[0]!.n);

    // Explicit NETWORK_QUIET_PROACTIVE=0 turns quietProactive off even in soft_priority_vouch mode.
    const overrideSvc = new NetworkService({
      url,
      clock,
      vouchingMode: "soft_priority_vouch",
      adapter: () => new DryRunAdapter(() => {}),
      networks: [{ id: "ntwrk:nyc", matchingEnabled: false }],
      tokens: "admin:adm-tok",
      webhookSecret: SECRET,
      env: { PLATFORM_ENV: "dev", NETWORK_QUIET_PROACTIVE: "0" },
      log: () => {},
    });
    open.push(overrideSvc);
    expect(overrideSvc.runtimeFor("ntwrk")!.net.quietProactiveEnabled()).toBe(false);
  }, T);
});

// spec/product/policies.md: "Re-evaluate dispatch when work resumes, and retain the terminal outcome."
describe.skipIf(!pgAvailable)("quietProactive persisted outbound queue (restart)", () => {
  test("queued growth and weekly rows do not drain after a restart into soft_priority_vouch", async () => {
    const url = await migratedDb("quiet_persisted_outbound");
    const sql = new SQL(url);
    const clock = new SimClock(Date.UTC(2026, 10, 8, 21)); // Sunday 16:00 New York
    const app = APPS.friendship;
    const calls: SendRequest[] = [];
    const makeAdapter = () => new BlooioAdapter({ app: app.id, from: "+12125550590", clock, log: () => {},
      provider: { kind: "sim", async send(request) {
        calls.push(request);
        return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" as const, acceptedAt: clock.now() };
      } } });
    const makeService = (adapter: BlooioAdapter, vouchingMode?: "soft_priority_vouch") => new NetworkService({
      url, clock, photoStorage: null, notify: false, log: () => {}, adapter: () => adapter,
      ...(vouchingMode ? { vouchingMode } : {}),
      env: { PLATFORM_ENV: "dev" },
      networks: [{ id: "friendship:nyc", matchingEnabled: false }],
      network: { plans: false, growth: true, runHour: 16 },
    });
    const adapter = makeAdapter();
    const service = makeService(adapter);
    let quietService: NetworkService | undefined;
    let liftedService: NetworkService | undefined;
    try {
      await service.start();
      const members = [];
      for (const [name, e164] of [["Ari", "+12125550591"], ["Bea", "+12125550592"]] as const) {
        const joined = await service.accounts.join(app, { e164, personId: null }, { firstName: name, age: 30, consent: { sms: true, wording: app.consent.text } });
        if (!joined.ok) throw new Error(`Fixture join refused for ${name}: ${joined.error}`);
        members.push({ id: joined.membership.memberId, personId: joined.membership.personId, name, e164, age: 30 });
      }
      const mini = new Mini(members, { app: app.id });
      await mini.onboard(members[0]!.id, members[1]!.id);
      const rt = service.runtimeFor(app.id)!;
      const saved = mini.net.exportState().members.map((member, i) => ({
        ...member, weekly: i === 0, lastCheckinAt: undefined, joinedAt: clock.now() - 20 * DAY,
        msgsIn: 10, lastGrowthAsk: 0, lastInbound: clock.now() - DAY, awaiting: undefined, onlyWhenAsked: false,
      }));
      await rt.unitOfWork(net => net.importState({ ...net.exportState(), members: saved }));
      // The line is under review, so both background sends commit to platform.outbound unsent.
      await adapter.lineSafety("review", "fixture");
      calls.length = 0;
      await service.tick();
      const queued = await sql<{ id: string; type: string }[]>`select id, type from network.messages
        where app_id=${app.id} and direction='outbound' and type in ('growth_ask', 'checkin') order by type`;
      expect(queued.map(row => row.type)).toEqual(["checkin", "growth_ask"]);
      for (const row of queued) expect(await adapter.queue.statusOf(row.id)).toBe("retry_scheduled");
      expect(calls).toEqual([]);
      await service.close();

      // Restart on the same database in soft_priority_vouch (quietProactive on), release the line, drain.
      clock.advance(4 * HOUR);
      const quietAdapter = makeAdapter();
      quietService = makeService(quietAdapter, "soft_priority_vouch");
      await quietService.start();
      const quietRt = quietService.runtimeFor(app.id)!;
      expect(quietRt.net.quietProactiveEnabled()).toBe(true);
      await quietAdapter.queue.setLineSafety(undefined);
      clock.advance(14 * HOUR);
      calls.length = 0;
      await quietRt.deliver();
      await quietRt.deliver();
      for (const row of queued) {
        const [stored] = await sql`select status, note, last_error, next_attempt_at, kind from platform.outbound where id=${row.id}`;
        expect(stored?.status, JSON.stringify(stored)).toBe("suppressed_ineligible");
      }
      expect(calls).toEqual([]);

      // The suppression is the retained terminal outcome (spec/product/policies.md), not a hold:
      // restarting with quiet mode lifted must not flush these stale background rows.
      await quietService.close();
      quietService = undefined;
      const liftedAdapter = makeAdapter();
      liftedService = makeService(liftedAdapter);
      await liftedService.start();
      const liftedRt = liftedService.runtimeFor(app.id)!;
      expect(liftedRt.net.quietProactiveEnabled()).toBe(false);
      await liftedAdapter.queue.setLineSafety(undefined);
      clock.advance(2 * HOUR);
      calls.length = 0;
      await liftedRt.deliver();
      await liftedRt.deliver();
      for (const row of queued) {
        const [stored] = await sql`select status from platform.outbound where id=${row.id}`;
        expect(stored?.status, JSON.stringify(stored)).toBe("suppressed_ineligible");
      }
      expect(calls).toEqual([]);
    } finally {
      await liftedService?.close().catch(() => {});
      await quietService?.close().catch(() => {});
      await service.close().catch(() => {});
      await sql.close();
      await dropDb(url);
    }
  }, T);

  test("the queued-row decision silences background kinds but not replies or match texts", () => {
    const row = (id: string, kind: string, oppId?: string) => ({ id, kind, ...(oppId ? { oppId } : {}) }) as never;
    // Standalone background rows committed before quiet mode started.
    expect(quietProactiveSilencesQueued(row("invite-notice:a:1", "transactional"), "info")).toBe(true);
    expect(quietProactiveSilencesQueued(row("weekly-checkin:a:1", "proactive"), "checkin")).toBe(true);
    expect(quietProactiveSilencesQueued(row("a:1", "proactive"), "growth_ask")).toBe(true);
    expect(quietProactiveSilencesQueued(row("a:2", "proactive"), "plan_probe")).toBe(true);
    expect(quietProactiveSilencesQueued(row("a:3", "proactive"), "question")).toBe(true);
    // A direct reply carrying a join receipt, a real match probe, and a booked reminder still go out.
    expect(quietProactiveSilencesQueued(row("invite-notice:a:2", "reply"), "info")).toBe(false);
    expect(quietProactiveSilencesQueued(row("a:4", "proactive", "opp1"), "probe")).toBe(false);
    expect(quietProactiveSilencesQueued(row("a:5", "transactional", "opp1"), "reminder")).toBe(false);
    expect(quietProactiveSilencesQueued(row("a:6", "reply"), "question")).toBe(false);
    expect(quietProactiveSilencesQueued(row("a:7", "safety"), "info")).toBe(false);
  });
});
