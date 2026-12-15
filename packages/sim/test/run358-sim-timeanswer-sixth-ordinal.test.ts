import { describe, expect, test } from "vitest";
import { timeAnswerText } from "../src/agent/policy.ts";

describe("sim-timeanswer-sixth-ordinal", () => {
  test("sim-timeanswer-sixth-ordinal", () => {
    { const options = Array.from({ length: 8 }, (_, i) => ({ key: String(i), label: "Day" + i + " 7pm" })); const rng = { pick: (xs: string[]) => xs[2] } as never; expect(timeAnswerText({ picks: ["5"], options }, rng)).toBe("The sixth one works."); expect(timeAnswerText({ picks: ["7"], options }, rng)).toBe("The eighth one works."); }
    { const options = Array.from({ length: 8 }, (_, i) => ({ key: String(i), label: "Day" + i + " 7pm" })); const rng = { pick: (xs: string[]) => xs[2] } as never; expect(timeAnswerText({ picks: ["0"], options }, rng)).toBe("The first one works."); }
  });
});
