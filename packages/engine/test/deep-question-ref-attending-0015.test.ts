import { describe, expect, test } from "vitest";
import { parseDeepVerdict, RUBRIC_KEYS } from "../src/judgeDeep.ts";

const raw = (ref: string) => ({
  steelman_for: "for", steelman_against: "against", reasoning: "because",
  verdict: "insufficient_information", match_probability: 0.5,
  rubric: Object.fromEntries(RUBRIC_KEYS.map(k => [k, 3])),
  question_to_ask: { ref, question: "Are you free on Saturday?" },
});

describe("parseDeepVerdict question_to_ask", () => {
  test("a question addressed to a ref who is not attending is dropped", () => {
    expect(parseDeepVerdict(raw("P9"), ["P1", "P2"]).question).toBeUndefined();
  });

  test("a question for an attending ref is kept", () => {
    expect(parseDeepVerdict(raw("P1"), ["P1", "P2"]).question).toEqual({ ref: "P1", question: "Are you free on Saturday?" });
  });
});
