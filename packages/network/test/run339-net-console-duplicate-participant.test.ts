import { describe, expect, test } from "vitest";
import { consoleRows } from "../src/store.ts";

describe("net-console-duplicate-participant", () => {
  test("net-console-duplicate-participant", () => {
    const state = { savedAt: 1000, opps: [{ id: "o1", kind: "plan", stage: "probing", origin: "engine", generator: "g", category: "social", objective: "x", score: 1, components: {}, explanations: [], exploration: false, participants: ["a", "a", "b"], alternates: [], status: [] }], requests: [] } as never;
    expect(consoleRows(state).participations.map(r => r.member_id)).toEqual(["a", "b"]);
    const state2 = { savedAt: 1000, opps: [{ id: "o1", kind: "plan", stage: "probing", origin: "engine", generator: "g", category: "social", objective: "x", score: 1, components: {}, exploration: false, participants: ["a"], alternates: ["x", "x"], status: [] }], requests: [] } as never; expect(consoleRows(state2).participations.map(r => r.member_id)).toEqual(["a", "x"]);
  });
});
