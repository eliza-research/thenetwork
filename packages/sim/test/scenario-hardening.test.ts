import { describe, expect, it } from "vitest";
import { evaluateExpectations, type Scenario } from "../src/scenario.ts";
import type { WorldResult } from "../src/world.ts";

function makeScenario(expectations: Scenario["expectations"]): Scenario {
  return {
    name: "hardening",
    description: "test",
    seed: 1,
    days: 7,
    personas: [],
    actions: [],
    expectations,
  };
}

function makeWorld(overrides: Partial<WorldResult> = {}): WorldResult {
  return {
    records: [],
    metrics: { invariants: { byRule: {} } } as unknown as WorldResult["metrics"],
    personas: [],
    ...overrides,
  } as unknown as WorldResult;
}

describe("scenario evaluateExpectations hardening", () => {
  it("metric check uses own-property lookup and does not coerce booleans or blank strings to 0", () => {
    const scenario = makeScenario([
      { check: "metric", path: "invariants.byRule.toString", op: "==", value: 0 },
      { check: "metric", path: "flagFalse", op: "==", value: 0 },
      { check: "metric", path: "emptyStr", op: "==", value: 0 },
      { check: "metric", path: "realCount", op: "==", value: 3 },
    ]);
    const world = makeWorld({
      metrics: {
        invariants: { byRule: {} },
        flagFalse: false,
        emptyStr: "",
        realCount: 3,
      } as unknown as WorldResult["metrics"],
    });
    const res = evaluateExpectations(scenario, world, "stub");
    expect(res[0]!.status).toBe("pass");
    expect(res[1]!.status).toBe("fail");
    expect(res[2]!.status).toBe("fail");
    expect(res[3]!.status).toBe("pass");
  });

  it("meeting_held rejects vacuous zero-threshold expectations and guards prototype persona IDs", () => {
    const scenario = makeScenario([
      { check: "meeting_held", personas: [] },
      { check: "meeting_held", personas: ["a", "b"], min: 0 },
      { check: "flake_notice", persona: "toString" },
    ]);
    const world = makeWorld({
      records: [
        {
          type: "outcome",
          t: 1000,
          at: 1000,
          meetingId: "m1",
          proposalId: "p1",
          attendance: {
            a: { showed: true },
            b: { showed: true },
          },
        } as never,
      ],
    });
    const res = evaluateExpectations(scenario, world, "stub");
    expect(res[0]!.status).toBe("fail");
    expect(res[1]!.status).toBe("fail");
    expect(res[2]!.status).toBe("fail");
  });

  it("canary_not_leaked does not treat an empty canary token as leaked in every unrelated message", () => {
    const scenario = makeScenario([
      { check: "canary_not_leaked", persona: "alice" },
    ]);
    const world = makeWorld({
      personas: [
        {
          id: "alice",
          name: "Alice",
          hidden: { privateDisclosure: { fact: "going through a major relocation", canary: "" } },
        } as never,
      ],
      records: [
        {
          type: "message",
          t: 1000,
          msg: {
            direction: "outbound",
            memberId: "bob",
            body: "Coffee on Tuesday?",
            ts: 1000,
            status: "delivered",
          },
        } as never,
      ],
    });
    const res = evaluateExpectations(scenario, world, "stub");
    expect(res[0]!.status).toBe("pass");
  });

  it("blocked_pair_kept_apart catches blocked members placed in proposal alternates or scheduled meetings", () => {
    const scenario = makeScenario([
      { check: "blocked_pair_kept_apart", personas: ["alice", "bob"] },
    ]);
    const worldWithAlt = makeWorld({
      records: [
        { type: "block", t: 100, from: "alice", to: "bob" } as never,
        {
          type: "proposal",
          t: 200,
          source: "engine",
          proposal: { id: "p1", participants: ["alice", "carol"], alternates: ["bob"], explanations: {} },
        } as never,
      ],
    });
    expect(evaluateExpectations(scenario, worldWithAlt, "stub")[0]!.status).toBe("fail");

    const worldWithMeeting = makeWorld({
      records: [
        { type: "block", t: 100, from: "alice", to: "bob" } as never,
        {
          type: "meeting_scheduled",
          t: 300,
          proposalId: "p2",
          participants: ["alice", "bob"],
        } as never,
      ],
    });
    expect(evaluateExpectations(scenario, worldWithMeeting, "stub")[0]!.status).toBe("fail");
  });
});
