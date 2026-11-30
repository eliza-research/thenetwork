import { expect, test } from "vitest";
import { DAY, HOUR } from "@thenetwork/core";
import { storedWorkBounceCurrent, workBounceKey, type NetworkState } from "../src/network.ts";
import { Mini } from "./mini.ts";

test("a deferred work-intro bounce check is suppressed once the outcome check-in window opens", async () => {
  const results: Record<string, { bounces: number; deferred: number; stage: string }> = {};
  for (const mode of ["expired", "boundary", "open"] as const) {
    const emails: Record<string, string> = { a: "ana@example.com", b: "ben@example.com" };
    const w = new Mini(
      [
        { id: "a", name: "Ana Diaz", age: 30, area: "Williamsburg", interests: ["startups", "ai"], skills: ["typescript"], quietHours: [23, 7] },
        { id: "b", name: "Ben Ito", age: 33, area: "SoHo", interests: ["startups", "ai"], skills: ["product"], quietHours: [23, 7] },
      ],
      {
        app: "peon",
        growth: false,
        workIntroEmailOf: id => emails[id],
      },
    );
    await w.onboard("a", "b");

    const oppId = w.propose(["a", "b"], { category: "professional", objective: "Engineering role intro" });
    await w.runUntil(() => w.net.opps.has(oppId), 2 * DAY);
    const opp = w.net.opps.get(oppId)!;
    await w.answerProbes(["a", "b"]);
    expect(opp.stage).toBe("scheduled");
    expect(opp.workIntro?.channel).toBe("WarmEmail");

    const sentAt = opp.workIntro!.emailSentAt ?? opp.seatAcceptedAt ?? opp.meetingAt!;
    const outcomeDueAt = opp.workIntro!.followupDueAt ?? (sentAt + 7 * DAY);
    const bounceKey = workBounceKey(oppId, "a");
    const bounces = () => w.sent.filter(s => s.to === "a" && s.meta.proposalId === oppId && s.meta.type === "info" && /come through|connect|intro/i.test(s.body)).length;
    const deferredBounces = () => w.net.exportState().deferred.filter(d => d.memberId === "a" && d.o.key === bounceKey).length;

    // Put Ana in quiet hours spanning the T+72h bounce check tick so the notice defers.
    w.members.find(m => m.id === "a")!.prefs.quietHours = [0, 23];
    w.clock.set(sentAt + 73 * HOUR);
    await w.net.tick(w.clock.now());
    expect(w.net.exportState().opps.find(o => o.id === oppId)?.workBounceSent).toBe(true);
    expect(bounces()).toBe(0);
    expect(deferredBounces()).toBe(1);

    if (mode === "expired") {
      // Advance past the T+7d outcome check-in while Ana is still in quiet hours.
      w.clock.set(outcomeDueAt + HOUR);
      await w.net.tick(w.clock.now());
      expect(w.net.exportState().opps.find(o => o.id === oppId)?.stage).toBe("done");
      expect(w.net.exportState().opps.find(o => o.id === oppId)?.feedbackSent).toBe(true);

      // Restart across state persistence and lift quiet hours: the stale T+72h bounce check must be dropped.
      w.restart();
      w.members.find(m => m.id === "a")!.prefs.quietHours = [23, 7];
      await w.until(12);
      await w.net.tick(w.clock.now());
    } else if (mode === "boundary") {
      // Lift quiet hours on the exact tick when outcomeDueAt arrives (before advance() moves stage to done).
      w.restart();
      w.members.find(m => m.id === "a")!.prefs.quietHours = [23, 7];
      w.clock.set(outcomeDueAt);
      await w.net.tick(w.clock.now());
    } else {
      // Lift quiet hours before the T+7d outcome window: the waiting T+72h bounce check still delivers.
      w.restart();
      w.members.find(m => m.id === "a")!.prefs.quietHours = [23, 7];
      w.clock.set(sentAt + 76 * HOUR);
      await w.until(12);
      await w.net.tick(w.clock.now());
    }

    results[mode] = {
      bounces: bounces(),
      deferred: deferredBounces(),
      stage: w.net.exportState().opps.find(o => o.id === oppId)?.stage ?? "missing",
    };
  }

  expect(results).toEqual({
    expired: { bounces: 0, deferred: 0, stage: "done" },
    boundary: { bounces: 0, deferred: 0, stage: "done" },
    open: { bounces: 1, deferred: 0, stage: "scheduled" },
  });
});

test("storedWorkBounceCurrent enforces stage, roster, declined state, key, and outcome window", () => {
  const sentAt = 1_700_000_000_000;
  const dueAt = sentAt + 7 * DAY;
  const baseOpp = () => ({
    id: "opp-1",
    stage: "scheduled" as const,
    participants: ["peon:a", "peon:b"],
    status: [["peon:a", "yes"], ["peon:b", "yes"]] as [string, string][],
    workIntro: { channel: "WarmEmail" as const, emailSentAt: sentAt, followupDueAt: dueAt },
    feedbackSent: false,
    finalized: false,
  });
  const makeState = (oppOverride: Record<string, unknown> = {}, declinedIds: string[] = []) => ({
    declinedIds,
    opps: [{ ...baseOpp(), ...oppOverride }],
  }) as unknown as NetworkState;

  const key = workBounceKey("opp-1", "peon:a");
  expect(storedWorkBounceCurrent(makeState(), "peon:a", "opp-1", key, dueAt - 1)).toBe(true);
  expect(storedWorkBounceCurrent(makeState(), "peon:a", "opp-1", key, dueAt)).toBe(false);
  expect(storedWorkBounceCurrent(makeState({ stage: "done" }), "peon:a", "opp-1", key, dueAt - HOUR)).toBe(false);
  expect(storedWorkBounceCurrent(makeState({ stage: "closed" }), "peon:a", "opp-1", key, dueAt - HOUR)).toBe(false);
  expect(storedWorkBounceCurrent(makeState({ feedbackSent: true }), "peon:a", "opp-1", key, dueAt - HOUR)).toBe(false);
  expect(storedWorkBounceCurrent(makeState({ finalized: true }), "peon:a", "opp-1", key, dueAt - HOUR)).toBe(false);
  expect(storedWorkBounceCurrent(makeState({ status: [["peon:a", "yes"], ["peon:b", "declined"]] }), "peon:a", "opp-1", key, dueAt - HOUR)).toBe(false);
  expect(storedWorkBounceCurrent(makeState({ status: [["peon:a", "declined"], ["peon:b", "yes"]] }), "peon:a", "opp-1", key, dueAt - HOUR)).toBe(false);
  expect(storedWorkBounceCurrent(makeState(), "peon:a", "opp-1", key, dueAt - HOUR)).toBe(true);
  expect(storedWorkBounceCurrent(makeState({}, ["peon:a"]), "peon:a", "opp-1", key, dueAt - HOUR)).toBe(false);
  expect(storedWorkBounceCurrent(makeState(), "peon:a", "opp-1", workBounceKey("opp-1", "peon:b"), dueAt - HOUR)).toBe(false);

  // Fallback to emailSentAt + 7d when followupDueAt is omitted.
  const noFollowup = makeState({ workIntro: { channel: "WarmEmail", emailSentAt: sentAt } });
  expect(storedWorkBounceCurrent(noFollowup, "peon:a", "opp-1", key, sentAt + 7 * DAY - 1)).toBe(true);
  expect(storedWorkBounceCurrent(noFollowup, "peon:a", "opp-1", key, sentAt + 7 * DAY)).toBe(false);
});
