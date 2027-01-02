// PR #454: a flow earlier in the weekly batch can hold a member; later probes to that pair stop.
import { expect, test } from "vitest";
import { loveMetrics } from "../src/apps/love/metrics.ts";
import { BASELINES } from "../src/apps/love/baselines.ts";
import { loveEngineMatcher } from "../src/apps/love/enginePack.ts";
import { worldOptions } from "../src/apps/love/packEval.ts";
import { runLoveWorld, runLoveWorldAsync, type LoveProposal } from "../src/apps/love/world.ts";

test("Love dispatch stops later probes after a native flow places either member on hold", () => {
  for (const relay of [undefined, true, { engine: true }] as const) {
    let probes = 0, heldProbes = 0;
    let oneWayFacts = 0;
    const selected = new Map<string, LoveProposal>();
    const r = runLoveWorld({ seed: 7, perCity: 120, weeks: 8, ...worldOptions(relay === undefined ? {} : { relay, review: 3 }), matcher(w) {
      const native = BASELINES.greedy(w), answer = w.behavior.answerProbe.bind(w.behavior);
      w.behavior.answerProbe = (id, key, ctx, options, alternatives) => {
        const p = selected.get(key);
        if (!p) throw new Error("Unknown native proposal");
        probes++;
        if (id === p.partner && p.sharedFact && !p.partnerFact) {
          oneWayFacts++;
          expect(ctx.sharedFactMatch).toBe(false);
        }
        if (w.state.safetyHolds.some(h => h.from <= w.state.now && (h.to === undefined || h.to > w.state.now) && (h.memberId === p.first || h.memberId === p.partner))) heldProbes++;
        return answer(id, key, ctx, options, alternatives);
      };
      return { ...native, propose(ctx) {
        const proposals = native.propose(ctx);
        if (!Array.isArray(proposals)) throw new Error("Expected native synchronous proposals");
        proposals.forEach((p, i) => selected.set(`w${ctx.week}:${i}:${p.first}:${p.partner}`, p));
        return proposals;
      } };
    } });
    expect(probes).toBeGreaterThan(0);
    expect(r.world.state.safetyHolds.length).toBeGreaterThan(0);
    expect(heldProbes).toBe(0);
    expect(oneWayFacts).toBeGreaterThan(0);
  }
});

test("Love carries sent proposals into the engine's next 30 days of exposure history", async () => {
  const matcher = loveEngineMatcher();
  const seen: string[][] = [];
  const r = await runLoveWorldAsync({
    seed: 7, perCity: 40, weeks: 6,
    matcher: { ...matcher, propose(ctx) {
      seen.push(ctx.snapshot.recentProposals.map(p => p.id));
      return matcher.propose(ctx);
    } },
  });
  const dispatched = r.flows.filter(f => f.stage !== "dropped_first_cap" && f.stage !== "dropped_policy");
  expect(dispatched.some(f => f.week === 0)).toBe(true);
  for (const [week, ids] of seen.entries()) {
    expect(ids).toEqual(dispatched.filter(f => f.week < week && (week - f.week) * 7 < 30).map(f => f.key));
  }
});

// spec/opportunityLifecycle.md, "A new minor signal closes an opportunity involving that person".
test("Love cancels a booked date after a relay age signal and still records the reveal", () => {
  const r = runLoveWorld({
    seed: 13, perCity: 300, weeks: 4, matcher: BASELINES.random,
    ...worldOptions({ catfish: 0.005, bodyTypes: true, relay: { engine: true }, review: 3, widen: true, checkin: true, rater: true }),
  });
  const closed = r.flows.filter(f => f.stage === "cancelled_for_age");
  expect(closed.length).toBeGreaterThan(0);
  for (const f of closed) {
    expect(f.revealed).toBe(true);
    expect(f.outcome).toBeUndefined();
    expect(r.world.state.interactions.find(i => i.id === f.key)).toMatchObject({ outcome: "cancelled" });
    expect(r.world.state.safetyHolds.some(h => [f.first, f.partner].includes(h.memberId) && h.reason === "relay: age under 18 stated")).toBe(true);
  }
});

test("Love never reveals a booking at a time either person declined", () => {
  const picks = new Map<string, number[][]>();
  const r = runLoveWorld({ seed: 7, perCity: 150, weeks: 4, matcher(w) {
    const answer = w.behavior.answerProbe.bind(w.behavior);
    w.behavior.answerProbe = (id, key, ctx, options) => {
      // Exercise a plain refusal without a volunteered counteroffer.
      const reply = answer(id, key, ctx, options);
      if (reply.yes) picks.set(key, [...(picks.get(key) ?? []), reply.picks]);
      return reply;
    };
    return BASELINES.random();
  } });
  const rejected = r.flows.filter(f => picks.get(f.key)?.[1]?.length === 0);
  expect(rejected.length).toBeGreaterThan(0);
  expect(rejected.filter(f => f.revealed).length).toBe(0);
  const revealed = r.flows.filter(f => f.revealed);
  const backouts = revealed.filter(f => f.stage === "backout");
  expect(backouts.length).toBeGreaterThan(0);
  expect(loveMetrics(r).backoutRate).toBeCloseTo(backouts.length / revealed.length);
  const retried = r.flows.filter(f => picks.get(f.key)?.[0]?.length === 0 && f.revealed);
  expect(retried.length).toBeGreaterThan(0);
  for (const f of retried) expect(f.options).not.toContain(f.slot);
  for (const f of revealed) {
    const [first, second] = picks.get(f.key)!;
    expect(second).toContain(f.slot);
    if (first!.length) expect(first).toContain(f.slot);
    expect(f.slot).toBe(Math.min(...second!));
  }
});

test("a separate yes and counteroffer need a fresh acceptance from the other person before reveal", () => {
  const runs = [3, 7].map(seed => runLoveWorld({ seed, perCity: 150, weeks: 4, matcher: BASELINES.random }));
  const counters = runs.flatMap(result => result.flows.filter(flow => flow.counter?.length));
  expect(counters.some(f => f.retryOptions?.length)).toBe(true);
  expect(counters.some(f => !f.revealed && f.stage === "no_common_time")).toBe(true);
  expect(counters.some(f => f.revealed)).toBe(true);
  for (const result of runs) for (const f of result.flows) {
    if (!f.counter) continue;
    expect(f.firstYes && f.partnerYes).toBe(true);
    for (const slot of f.counter) {
      expect(f.options).not.toContain(slot);
      expect(f.retryOptions ?? []).not.toContain(slot);
    }
    if (!f.revealed) continue;
    expect(f.counter).toContain(f.slot);
    for (const id of [f.first, f.partner]) {
      expect(result.world.oracle.free(id, f.week, f.slot!)).toBe(true);
    }
  }
});
