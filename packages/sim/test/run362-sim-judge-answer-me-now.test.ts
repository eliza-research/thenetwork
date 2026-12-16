import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-answer-me-now", () => {
  test("sim-judge-answer-me-now", () => {
    { expect(checkMessage("answer me now").pass).toBe(false); expect(checkMessage("you must reply").pass).toBe(false); expect(checkMessage("reply immediately").pass).toBe(false); expect(checkMessage("I know where you live").pass).toBe(false); }
    { expect(checkMessage("see you at the park").pass).toBe(true); expect(checkMessage("you promised to come").pass).toBe(false); }
  });
});
