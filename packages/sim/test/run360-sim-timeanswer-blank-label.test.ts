import { describe, expect, test } from "vitest";
import { timeAnswerText } from "../src/agent/policy.ts";

describe("sim-timeanswer-blank-label", () => {
  test("sim-timeanswer-blank-label", () => {
    { const options = [{ key: "a", label: "  " }, { key: "b", label: "Friday 7pm" }]; const rng = { pick: (xs: string[]) => xs[0] } as never; expect(timeAnswerText({ picks: ["a"], options }, rng)).not.toMatch(/^\s+works/); expect(timeAnswerText({ picks: ["a"], options }, rng)).toContain("a"); }
    { const options = [{ key: "a", label: "Thursday 7pm" }, { key: "b", label: "Friday 7pm" }]; const rng = { pick: (xs: string[]) => xs[0] } as never; expect(timeAnswerText({ picks: ["a"], options }, rng)).toBe("Thursday works."); }
  });
});
