import { describe, expect, test } from "vitest";
import { scoreboard } from "../src/scoring.ts";

const opp = (participants: string[], status: Record<string, string>) => ({
  source: "player", participants, status, state: "COMPLETED", enjoyment: { m1: 1 },
}) as never;

describe("scoreboard participant counts", () => {
  test("a participant listed twice is counted once", () => {
    const [line] = scoreboard([opp(["m1", "m1", "m2"], { m1: "attended", m2: "no_show" })]);
    expect(line?.accepted).toBe(2);
    expect(line?.showRate).toBe(0.5);
  });
  test("distinct participants still count each", () => {
    const [line] = scoreboard([opp(["m1", "m2"], { m1: "attended", m2: "attended" })]);
    expect(line?.accepted).toBe(2);
    expect(line?.showRate).toBe(1);
  });
});
