import { describe, expect, test } from "vitest";
import { evaluateMissions } from "../src/scoring.ts";

const DAY = 86_400_000;
const ctx = (now: number, start: number) => ({ now, start, community: () => undefined, newcomer: () => false, scores: [] });

describe("mission elapsed days", () => {
  test("a clock set before the start counts no days, not negative days", () => {
    const missions = evaluateMissions([], ctx(0, 3 * DAY));
    expect(missions.find(m => m.id === "do_no_harm")!.progress).toContain("day 0/7");
    expect(missions.find(m => m.id === "do_no_harm")!.done).toBe(false);
  });
  test("seven played days still read as seven", () => {
    const missions = evaluateMissions([], ctx(7 * DAY, 0));
    expect(missions.find(m => m.id === "do_no_harm")!.progress).toContain("day 7/7");
  });
});
