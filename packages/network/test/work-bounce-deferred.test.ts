import { expect, test } from "vitest";
import { DAY, HOUR, SimClock } from "@thenetwork/core";
import type { QueueOptions, QueueRow } from "../../blooio/src/outbound-queue.ts";
import type { SQL } from "../../core/src/runtime/postgres.ts";
import { BlooioAdapter } from "../service/channel.ts";
import type { NetworkRuntime } from "../service/runtime.ts";
import { storedWorkBounceCurrent, workBounceKey, type NetworkState } from "../src/network.ts";
import { Mini } from "./mini.ts";

function makeStoredBounceState(
  sentAt: number,
  dueAt: number,
  oppOverride: Record<string, unknown> = {},
  declinedIds: string[] = [],
): NetworkState {
  return {
    declinedIds,
    opps: [{
      id: "opp-wb-1",
      stage: "scheduled",
      participants: ["career:p1", "career:p2"],
      status: [["career:p1", "yes"], ["career:p2", "yes"]],
      workIntro: { channel: "WarmEmail", emailSentAt: sentAt, followupDueAt: dueAt },
      feedbackSent: false,
      finalized: false,
      ...oppOverride,
    }],
  } as unknown as NetworkState;
}

test("a deferred work-intro bounce check is suppressed once the outcome check-in window opens", async () => {
  const results: Record<string, { bounces: number; deferred: number; stage: string }> = {};
  for (const mode of ["expired", "boundary", "open"] as const) {
    const addresses: Record<string, string> = { p1: "mira@example.com", p2: "noah@example.com" };
    const sim = new Mini(
      [
        { id: "p1", name: "Mira Chen", age: 31, area: "Brooklyn Heights", interests: ["fintech", "systems"], skills: ["rust"], quietHours: [23, 7] },
        { id: "p2", name: "Noah Patel", age: 34, area: "Tribeca", interests: ["fintech", "systems"], skills: ["design"], quietHours: [23, 7] },
      ],
      { app: "career", growth: false, workIntroEmailOf: id => addresses[id] },
      { sendWorkEmail: req => ({ delivered: true, sentAt: req.at }) },
    );
    await sim.onboard("p1", "p2");

    const oppId = sim.propose(["p1", "p2"], { category: "professional", objective: "Staff backend intro" });
    await sim.runUntil(() => sim.net.opps.has(oppId), 2 * DAY);
    const opp = sim.net.opps.get(oppId)!;
    await sim.answerProbes(["p1", "p2"]);
    expect(opp.stage).toBe("scheduled");
    expect(opp.workIntro?.channel).toBe("WarmEmail");

    const sentAt = opp.workIntro!.emailSentAt ?? opp.seatAcceptedAt ?? opp.meetingAt!;
    const outcomeDueAt = opp.workIntro!.followupDueAt ?? (sentAt + 7 * DAY);
    const bounceKey = workBounceKey(oppId, "p1");
    const countBounces = () => sim.sent.filter(s => s.to === "p1" && s.meta.proposalId === oppId && s.meta.type === "info" && /come through|connect|intro/i.test(s.body)).length;
    const countDeferred = () => sim.net.exportState().deferred.filter(d => d.memberId === "p1" && d.o.key === bounceKey).length;

    sim.members.find(m => m.id === "p1")!.prefs.quietHours = [0, 23];
    sim.clock.set(sentAt + 73 * HOUR);
    await sim.net.tick(sim.clock.now());
    expect(sim.net.exportState().opps.find(o => o.id === oppId)?.workBounceSent).toBe(true);
    expect(countBounces()).toBe(0);
    expect(countDeferred()).toBe(1);

    if (mode === "expired") {
      sim.clock.set(outcomeDueAt + HOUR);
      await sim.net.tick(sim.clock.now());
      expect(sim.net.exportState().opps.find(o => o.id === oppId)?.stage).toBe("done");
      expect(sim.net.exportState().opps.find(o => o.id === oppId)?.feedbackSent).toBe(true);
      sim.restart();
      sim.members.find(m => m.id === "p1")!.prefs.quietHours = [23, 7];
      await sim.until(12);
      await sim.net.tick(sim.clock.now());
    } else if (mode === "boundary") {
      sim.restart();
      sim.members.find(m => m.id === "p1")!.prefs.quietHours = [23, 7];
      sim.clock.set(outcomeDueAt);
      await sim.net.tick(sim.clock.now());
    } else {
      sim.restart();
      sim.members.find(m => m.id === "p1")!.prefs.quietHours = [23, 7];
      sim.clock.set(sentAt + 76 * HOUR);
      await sim.until(12);
      await sim.net.tick(sim.clock.now());
    }

    results[mode] = {
      bounces: countBounces(),
      deferred: countDeferred(),
      stage: sim.net.exportState().opps.find(o => o.id === oppId)?.stage ?? "missing",
    };
  }

  expect(results).toEqual({
    expired: { bounces: 0, deferred: 0, stage: "done" },
    boundary: { bounces: 0, deferred: 0, stage: "done" },
    open: { bounces: 1, deferred: 0, stage: "scheduled" },
  });
});

test("lineQueue admit refuses a queued work-bounce row once the outcome window opens and admits it while current", async () => {
  const sentAt = 1_700_000_000_000;
  const dueAt = sentAt + 7 * DAY;
  const clock = new SimClock(dueAt - HOUR);
  const adapter = new BlooioAdapter({
    app: "career",
    from: "+12125550910",
    clock,
    log: () => {},
    provider: { kind: "sim", send: async req => ({ providerMessageId: `sim:${req.idempotencyKey}`, status: "sent" }) },
  });
  let state = makeStoredBounceState(sentAt, dueAt);
  let storedBody = "Did the intro to Noah come through?";

  const fakeTx = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    const query = strings.join("?").replace(/\s+/g, " ").trim().toLowerCase();
    if (query === "select state from network.network_state where app_id=? and id=?") return Promise.resolve([{ state }]);
    if (query.includes("from network.messages") && query.includes("direction='outbound'") && query.includes("type='info'")) {
      return Promise.resolve(values.includes(storedBody) ? [{ id: workBounceKey("opp-wb-1", "career:p1") }] : []);
    }
    return Promise.resolve([]);
  }) as unknown as SQL;
  (fakeTx as unknown as { array?: unknown }).array = () => [];

  const stubRt = {
    db: fakeTx,
    pg: { id: "career:nyc" },
    city: "nyc",
    instance: "test",
    outboundRecipientKey: (r: QueueRow) => r.to,
    careerHireAdmission: async () => ({ ok: true as const }),
    view: { isCurrent: async () => true },
    capTake: () => true,
    capRelease: () => {},
  } as unknown as NetworkRuntime;
  adapter.attach(stubRt);

  const admit = (adapter.queue as unknown as { o: QueueOptions }).o.checks.admit!;
  const row = (kind: QueueRow["kind"], text = storedBody): QueueRow => ({
    id: workBounceKey("opp-wb-1", "career:p1"),
    app: "career",
    memberId: "career:p1",
    oppId: "opp-wb-1",
    to: "+12125550911",
    kind,
    text,
    city: "nyc",
  } as unknown as QueueRow);

  for (const kind of ["reply", "transactional", "proactive"] as const) {
    state = makeStoredBounceState(sentAt, dueAt);
    expect(await admit(row(kind), fakeTx)).toEqual({ ok: true });
  }

  state = makeStoredBounceState(sentAt, dueAt, { stage: "done", feedbackSent: true });
  expect(await admit(row("proactive"), fakeTx)).toEqual({ ok: false, reason: "work_bounce_changed" });

  state = makeStoredBounceState(sentAt, dueAt, { status: [["career:p1", "yes"], ["career:p2", "declined"]] });
  expect(await admit(row("proactive"), fakeTx)).toEqual({ ok: false, reason: "work_bounce_changed" });

  state = makeStoredBounceState(sentAt, dueAt);
  expect(await admit(row("proactive", "stale body"), fakeTx)).toEqual({ ok: false, reason: "work_bounce_changed" });

  clock.set(dueAt);
  for (const kind of ["reply", "transactional", "proactive"] as const) {
    expect(await admit(row(kind), fakeTx)).toEqual({ ok: false, reason: "work_bounce_changed" });
  }
});

test("storedWorkBounceCurrent enforces stage, roster, declined state, key, and outcome window", () => {
  const sentAt = 1_700_000_000_000;
  const dueAt = sentAt + 7 * DAY;
  const key = workBounceKey("opp-wb-1", "career:p1");

  expect(storedWorkBounceCurrent(makeStoredBounceState(sentAt, dueAt), "career:p1", "opp-wb-1", key, dueAt - 1)).toBe(true);
  expect(storedWorkBounceCurrent(makeStoredBounceState(sentAt, dueAt), "career:p1", "opp-wb-1", key, dueAt)).toBe(false);
  expect(storedWorkBounceCurrent(makeStoredBounceState(sentAt, dueAt, { stage: "done" }), "career:p1", "opp-wb-1", key, dueAt - HOUR)).toBe(false);
  expect(storedWorkBounceCurrent(makeStoredBounceState(sentAt, dueAt, { stage: "closed" }), "career:p1", "opp-wb-1", key, dueAt - HOUR)).toBe(false);
  expect(storedWorkBounceCurrent(makeStoredBounceState(sentAt, dueAt, { feedbackSent: true }), "career:p1", "opp-wb-1", key, dueAt - HOUR)).toBe(false);
  expect(storedWorkBounceCurrent(makeStoredBounceState(sentAt, dueAt, { finalized: true }), "career:p1", "opp-wb-1", key, dueAt - HOUR)).toBe(false);
  expect(storedWorkBounceCurrent(makeStoredBounceState(sentAt, dueAt, { status: [["career:p1", "yes"], ["career:p2", "declined"]] }), "career:p1", "opp-wb-1", key, dueAt - HOUR)).toBe(false);
  expect(storedWorkBounceCurrent(makeStoredBounceState(sentAt, dueAt, { status: [["career:p1", "declined"], ["career:p2", "yes"]] }), "career:p1", "opp-wb-1", key, dueAt - HOUR)).toBe(false);
  expect(storedWorkBounceCurrent(makeStoredBounceState(sentAt, dueAt, { participants: ["career:p2", "career:p3"] }), "career:p1", "opp-wb-1", key, dueAt - HOUR)).toBe(false);
  expect(storedWorkBounceCurrent(makeStoredBounceState(sentAt, dueAt, {}, ["career:p1"]), "career:p1", "opp-wb-1", key, dueAt - HOUR)).toBe(false);
  expect(storedWorkBounceCurrent(makeStoredBounceState(sentAt, dueAt), "career:p1", "opp-wb-1", workBounceKey("opp-wb-1", "career:p2"), dueAt - HOUR)).toBe(false);

  const noFollowup = makeStoredBounceState(sentAt, dueAt, { workIntro: { channel: "WarmEmail", emailSentAt: sentAt } });
  expect(storedWorkBounceCurrent(noFollowup, "career:p1", "opp-wb-1", key, sentAt + 7 * DAY - 1)).toBe(true);
  expect(storedWorkBounceCurrent(noFollowup, "career:p1", "opp-wb-1", key, sentAt + 7 * DAY)).toBe(false);
});
