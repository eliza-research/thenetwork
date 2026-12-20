import { describe, expect, test } from "vitest";
import { LoveBehavior } from "../src/apps/love/behavior.ts";

describe("answerProbe duplicate options", () => {
  test("each offered slot is picked once", () => {
    const oracle = {
      p: () => ({ hidden: { adversary: "romance_scammer", replyProb: 1, latencyMedianMin: 5 } }),
      probeYesProb: () => 1,
      freeSlots: (_id: string, _week: number, options: readonly number[]) => [...options],
    };
    const behavior = new LoveBehavior(oracle as never, 7);
    const answer = behavior.answerProbe("m1" as never, "flow", { week: 1 } as never, [2, 2, 3, 3]);
    expect(answer.yes).toBe(true);
    expect(answer.picks).toEqual([2, 3]);
  });
});
