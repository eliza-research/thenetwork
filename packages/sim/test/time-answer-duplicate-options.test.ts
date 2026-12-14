import { describe, expect, test } from "vitest";
import { timeAnswerText } from "../src/agent/policy.ts";

const rng = { pick: (xs: string[]) => xs[0] } as never;
const option = (key: string, label: string) => ({ key, label });

describe("timeAnswerText duplicated options", () => {
  test("one option listed twice is one option, not either of two", () => {
    const text = timeAnswerText(
      { picks: ["a"], options: [option("a", "Sat 7pm"), option("a", "Sat 7pm")] } as never,
      rng,
    );
    expect(text).toBe("Sat works.");
  });

  test("distinct options keep their reading", () => {
    const options = [option("a", "Sat 7pm"), option("b", "Sun 7pm")];
    expect(timeAnswerText({ picks: ["a", "b"], options } as never, rng)).toBe("Either works!");
    expect(timeAnswerText({ picks: ["a", "a"], options } as never, rng)).toBe("Sat works.");
    expect(timeAnswerText({ picks: [], options } as never, rng)).toContain("Neither works");
  });
});
