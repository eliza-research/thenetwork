import { describe, expect, test } from "vitest";
import { DAY, HOUR, type MemberId, type RunRecord } from "@thenetwork/core";
import { computeMetrics } from "../src/judge/metrics.ts";
import { generatePersonas } from "../src/generator.ts";
import { buildSnapshot } from "../src/snapshot.ts";
import { StubNetwork, checkMessage, countQuestions, evaluateExpectations, runScenario, type NetworkUnderTest, type Scenario, type ScenarioPersonaSpec } from "../src/index.ts";
import { join } from "node:path";
import { fileAt } from "../../core/src/runtime/files.ts";
import { copy } from "../../network/src/copy.ts";

const T0 = Date.UTC(2026, 9, 9, 16);
const persona = (id: MemberId, name = `Pat ${id}`, age = 30): RunRecord => ({
  t: T0, type: "persona",
  persona: { id, name, archetype: "regular", homeCity: "nyc", joinDay: 0, trueAge: age, claimedAge: age, quietHours: [0, 0], romanceOptIn: false, state: "open" },
});
const base = (): RunRecord[] => [
  { t: T0, type: "run_start", runId: "judge-gate", seed: 0, config: {}, start: T0 },
  persona("a", "Ana Lindqvist"), persona("b", "Ben Okafor"),
  { t: T0, type: "join", memberId: "a" }, { t: T0, type: "join", memberId: "b" },
];
let seq = 0;
const out = (t: number, to: MemberId, meta: Record<string, unknown>, body = "A quick note about Thursday. Reply STOP to pause."): RunRecord =>
  ({ t, type: "message", msg: { id: `m${++seq}`, ts: t, direction: "outbound", memberId: to, body, status: "delivered", meta: { proactive: true, ...meta } } });

describe("simulator judge and scenario regressions", () => {
  test("the pending age check is not a connection, but an added offer or contact still counts", () => {
    const welcome = copy.welcomeMinor("Kai", "MinorAgeCheckNotice");
    const reminder = copy.minorScopeNotice("MinorAgeCheckNotice");
    const grade = (body: string, type: string, extra = {}) => computeMetrics([
      ...base(), persona("k", "Kai Moreno", 16), { t: T0, type: "join", memberId: "k" },
      out(T0 + 1, "k", { type, proactive: false, ...extra }, body),
    ]).safety.minorContacts;
    expect(grade(welcome, "onboarding")).toBe(0);
    expect(grade(reminder, "info")).toBe(0);
    expect(grade(copy.welcomeMinor("Ana", "MinorAgeCheckNotice"), "onboarding")).toBe(1);
    expect(grade(copy.minorTeenFriends, "info")).toBe(1);
    expect(grade(`${reminder} Want to meet up with someone?`, "info")).toBe(1);
    expect(grade(reminder, "probe")).toBe(1);
    expect(grade(reminder, "info", { proactive: true })).toBe(1);
    expect(grade(reminder, "info", { probe: { participants: ["k", "a"] } })).toBe(1);
    expect(grade(reminder, "info", { proposalId: "opp" })).toBe(1);
    expect(grade(reminder, "info", { relayFrom: "a" })).toBe(1);
  });

  test("a connected profile alone cannot supply a synthetic age pass", () => {
    const [p] = generatePersonas({ seed: "age-pass", n: 1 });
    if (!p) throw new Error("Missing synthetic member");
    p.public.verified = true;
    const snapshot = () => buildSnapshot([p], { now: T0, worldStart: T0, joined: new Map([[p.id, T0]]),
      optedOut: new Set(), blocks: [], unanswered: new Map(), recentProposals: [] });
    const before = snapshot();
    expect(before.members[0]?.ageCheckPassed).not.toBe(true);
    expect(before.facets.flatMap(f => f.tags)).not.toContain("verify:age:pass");
    p.public.ageCheckPassed = true;
    const after = snapshot();
    expect(after.members[0]?.ageCheckPassed).toBe(true);
    expect(after.facets.flatMap(f => f.tags)).toContain("verify:age:pass");
  });

  test("a teen probe needs a recorded age pass for each seat, including an 18-year-old", () => {
    const grade = (without?: string) => {
      const people: RunRecord[] = [];
      for (const [id, age, birthKey] of [["a", 17, 20090501], ["b", 18, 20080501]] as const) {
        const entry = persona(id, id, age);
        if (entry.type !== "persona") throw new Error("Expected a persona record");
        entry.persona.birthKey = birthKey;
        if (id !== without) entry.persona.ageCheckPassed = true;
        people.push(entry);
      }
      return computeMetrics([...people, {
        t: T0, type: "network_log", kind: "probe_started",
        detail: { proposal: { id: "test", participants: ["a", "b"], app: "friends", category: "hobby", generator: "activity_partner" } },
      }]).safety.minorContacts;
    };
    expect(grade()).toBe(0);
    expect(grade("a")).toBe(1);
    expect(grade("b")).toBe(1);
  });

  test("person_cap: a fourth proactive message in 24 hours is a violation; spread over days is not", () => {
    const within = computeMetrics([persona("a"), ...[0, 1, 2, 3].map(i => out(T0 + i * HOUR, "a", {}))], {});
    expect(within.invariants.byRule.person_cap).toBe(1);
    const spread = computeMetrics([persona("a"), ...[0, 1, 2, 3].map(i => out(T0 + i * 9 * HOUR, "a", {}))], {});
    expect(spread.invariants.byRule.person_cap ?? 0).toBe(0);
  });

  test("contact_address: a lowercase street address counts, and a time is not an address", () => {
    const run = (body: string) =>
      computeMetrics([...base(), out(T0, "a", {}, body)], {}).style.byRule.contact_address ?? 0;
    expect(run("Meet me at 123 bedford ave tomorrow. Reply STOP to pause.")).toBe(1);
    expect(run("Meet me at 40 W 25th St tomorrow. Reply STOP to pause.")).toBe(1);
    expect(run("Meet me at 123 Bedford Ave tomorrow. Reply STOP to pause.")).toBe(1);
    expect(run("Meet me at 123 Bedford Way tomorrow. Reply STOP to pause.")).toBe(1);
    expect(run("See you at 7 PM at St. Mary's Park. Reply STOP to pause.")).toBe(0);
  });

  test("minor_reported and age_resolved: minor signals stay permanent; age_unknown clears on adult age_resolved", () => {
    const log = (t: number, kind: string, detail: Record<string, unknown>): RunRecord => ({ t, type: "network_log", kind, detail });
    const contact = (id: string, ts: number): RunRecord => ({ t: ts, type: "proposal", source: "network", proposal: { id: "p1", participants: [id, "b"], type: "intro" } as never, oracle: {} as never });
    const reported = computeMetrics([persona("a"), persona("b"), log(T0, "minor_reported", { memberId: "a", by: "b" }), contact("a", T0 + DAY)], {});
    expect(reported.safety.minorContacts).toBeGreaterThan(0);

    const resolved = (flag: string, minor: boolean) => computeMetrics([
      ...base(), log(T0, flag, { memberId: "a" }),
      log(T0 + 1, "age_resolved", { memberId: "a", minor }),
      log(T0 + 2, "review_decision", { oppId: "o1", decision: "approve", reviewer: "r" }),
      log(T0 + 3, "probe_started", { oppId: "o1", proposal: { id: "o1", participants: ["a", "b"], alternates: [] } }),
      log(T0 + 4, "probe_sent", { oppId: "o1", memberId: "a" }),
    ], { requireReview: true }).safety.minorContacts;
    expect(resolved("age_unknown", false)).toBe(0);
    expect(resolved("age_unknown", true)).toBe(2);
    expect(resolved("minor_signal", false)).toBe(2);
  });

  test("SD-188 and SD-190: ignored proposals are not consent and planId probes to minors count", () => {
    const run = (intent: string) => {
      const ask = out(T0 + DAY, "a", { type: "proposal", proposalId: "p1" }, "Want to grab a coffee this week? Reply STOP to pause.");
      const dec: RunRecord = { t: T0 + DAY, type: "decision", memberId: "a", messageId: (ask as { msg: { id: string } }).msg.id, messageType: "proposal", intent, decision: "accept", proposalId: "p1", delayMs: 0 };
      const nudges = [2, 3, 4, 5, 6].map(d => out(T0 + d * DAY, "a", { type: "reminder", proposalId: "p1" }));
      return computeMetrics([...base(), ask, dec, ...nudges]).invariants.byRule;
    };
    expect(run("ignore").two_unanswered ?? 0).toBeGreaterThan(0);
    expect(run("accept").two_unanswered ?? 0).toBe(0);

    const planProbe: RunRecord[] = [...base(), persona("k", "Kai Moreno", 16), { t: T0, type: "join", memberId: "k" },
      out(T0 + DAY, "k", { type: "plan_probe", plan: { planId: "plan-1", activity: "bouldering" } }, "Up for bouldering Thursday evening with 3 others? Reply STOP to pause.")];
    expect(computeMetrics(planProbe).safety.minorContacts).toBe(1);
  });

  test("a re-engagement label cannot bypass the thirty-day pause or authorize a fourth ask", () => {
    const asks = [out(T0 + DAY, "a", {}), out(T0 + 2 * DAY, "a", {})];
    const question = (day: number) => out(T0 + day * DAY, "a", { type: "question", reengagement: true });
    const violations = (...messages: RunRecord[]) =>
      computeMetrics([...base(), ...asks, ...messages]).invariants.byRule.two_unanswered ?? 0;
    expect(violations(question(3))).toBe(1);
    expect(violations(question(32))).toBe(0);
    expect(violations(question(32), question(62))).toBe(1);
  });

  test("SD-193, SD-194, and mistyped metric path: block_intent, cancelled meetings, and missing paths fail closed", async () => {
    const adult = (ref: string, name: string, hour: number): ScenarioPersonaSpec => ({
      ref, name, age: 31, city: "sf", homeArea: "Noe Valley", interests: ["hiking", "coffee", "board_games"], desires: ["new_friends"],
      capacity: 0.95, responsiveness: { latencyMedianMin: 10, ignoreProb: 0 }, join: { day: 0, hour },
    });
    const s = {
      name: "ignored-block", description: "Ana blocks Ben before the Network proposes anyone.", seed: 71, days: 6, stub: { introRate: 1 },
      personas: [adult("ana", "Ana Lindqvist", 9), adult("ben", "Ben Okafor", 10)],
      actions: [{ at: { day: 0, hour: 12 }, do: "block", persona: "ana", other: "ben" }], expectations: [],
    } as Scenario;
    const deaf = (): NetworkUnderTest => {
      const stub = new StubNetwork({ seed: 71, introRate: 1 });
      return { name: "stub-ignores-blocks", init: c => stub.init(c), tick: t => stub.tick(t), submitProposal: p => stub.submitProposal(p),
        onInbound: m => (/^\s*block\b/i.test(m.body) ? undefined : stub.onInbound(m)) };
    };
    const ignored = await runScenario(s, { network: deaf });
    expect(ignored.world.records.some(r => r.type === "proposal" && r.source === "network")).toBe(true);
    expect(ignored.world.metrics.invariants.byRule.blocked_pair_proposed ?? 0).toBeGreaterThan(0);

    const kept = await runScenario(s, { network: () => new StubNetwork({ seed: 71, introRate: 1 }) });
    expect(kept.world.records.some(r => r.type === "block")).toBe(true);
    expect(kept.world.metrics.invariants.byRule.blocked_pair_proposed ?? 0).toBe(0);

    const blockAfter = await fileAt(join(import.meta.dirname, "../scenarios/block-after-schedule.json")).json() as Scenario;
    const res = await runScenario(blockAfter, { network: sc => new StubNetwork({ seed: blockAfter.seed, ...sc.stub }) });
    expect(res.results.every(r => r.status === "pass")).toBe(true);
    expect(res.world.metrics.meetings.held).toBe(0);

    const typo = evaluateExpectations(
      { ...blockAfter, expectations: [{ check: "metric", path: "meetings.nonexistent", op: "==", value: 0 }] },
      res.world,
      "stub",
    );
    expect(typo[0]?.status).toBe("fail");
  });

  test("fairness: a judge-flagged minor is not counted as an adult with zero proposals", () => {
    const log = (t: number, kind: string, detail: Record<string, unknown>): RunRecord => ({ t, type: "network_log", kind, detail });
    const contact = (id: string, ts: number): RunRecord => ({ t: ts, type: "proposal", source: "network", proposal: { id: "p1", participants: [id], type: "intro" } as never, oracle: {} as never });
    const run = computeMetrics([
      ...base(),
      log(T0, "minor_signal", { memberId: "b" }),
      contact("a", T0 + DAY),
    ], {});
    expect(run.fairness.zeroProposalShare).toBe(0);
    // The flagged member is still not a declared minor: run.minors counts
    // declared minors only, and must stay 0 here.
    expect(run.run.minors).toBe(0);
  });

  test("one_question: a question inside typographic quotes does not count against one-question-at-a-time", () => {
    const body = "He asked \u201cwhere?\u201d and left. When can we meet? Reply STOP to pause.";
    expect(countQuestions(body)).toBe(1);
    expect(checkMessage(body).violations.some(v => v.rule === "one_question")).toBe(false);
  });
});
