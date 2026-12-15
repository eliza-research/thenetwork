import { describe, expect, test } from "vitest";
import { timeAnswerText } from "../src/agent/policy.ts";

describe("sim-timeanswer-fifth-option", () => {
  test("sim-timeanswer-fifth-option", () => {
    { const options = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((label, i) => ({ key: `k${i}`, label: `${label} 7pm` })); const rng = { pick: (xs: string[]) => xs[2] } as never; expect(timeAnswerText({ picks: ["k4"], options } as never, rng)).toBe("The fifth one works."); }
    { const options = ["Mon", "Tue", "Wed"].map((label, i) => ({ key: `k${i}`, label: `${label} 7pm` })); const rng = { pick: (xs: string[]) => xs[2] } as never; expect(timeAnswerText({ picks: ["k1"], options } as never, rng)).toBe("The second one works."); }
  });
});
