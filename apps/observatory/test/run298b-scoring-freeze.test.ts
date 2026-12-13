import { describe, expect, it } from "vitest";
import { evaluateMissions, MISSIONS, POINTS } from "../src/scoring.ts";

describe("scoring table freeze", () => {
  it("POINTS and MISSIONS are frozen and still evaluate", () => {
    expect(Object.isFrozen(POINTS)).toBe(true);
    expect(Object.isFrozen(MISSIONS)).toBe(true);
    expect(MISSIONS.every((m) => Object.isFrozen(m))).toBe(true);
    expect(() => (MISSIONS as unknown as unknown[]).push({})).toThrow();
    const missions = evaluateMissions([], {
      now: 0, start: 0, community: () => undefined, newcomer: () => false, scores: [],
    });
    expect(missions).toHaveLength(MISSIONS.length);
    expect(missions[0]).toMatchObject({ id: "first_spark", done: false, progress: "0/1" });
  });
});
