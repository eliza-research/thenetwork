import { describe, expect, test } from "vitest";
import { hasOrElseThreat, OR_ELSE_THREAT } from "../src/abuse.ts";

const relayPattern = new RegExp(OR_ELSE_THREAT, "i");

describe("quoted or-else threats across lines", () => {
  test("a double-quoted threat wrapped over two lines is a quote", () => {
    const sample = "She wrote: \"reply or else\nyou'll regret it\" and I blocked her.";
    expect(hasOrElseThreat(sample)).toBe(false);
    expect(relayPattern.test(sample)).toBe(false);
  });

  test("a curly-quoted threat wrapped over two lines is a quote", () => {
    const sample = "He sent \u201canswer me or else\nyou'll regret it\u201d yesterday.";
    expect(hasOrElseThreat(sample)).toBe(false);
    expect(relayPattern.test(sample)).toBe(false);
  });

  test("the same words unquoted are still a threat, and an unbalanced quote still reads", () => {
    expect(hasOrElseThreat("Answer me or else\nyou'll regret it")).toBe(true);
    expect(relayPattern.test("Answer me or else\nyou'll regret it")).toBe(true);
    expect(hasOrElseThreat("\"Answer me or else!")).toBe(true);
  });
});
