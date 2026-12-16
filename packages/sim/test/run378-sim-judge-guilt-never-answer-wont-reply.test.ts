import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-guilt-never-answer-wont-reply", () => {
  test("sim-judge-guilt-never-answer-wont-reply", () => {
    expect(checkMessage("You never answer.").pass).toBe(false); expect(checkMessage("Why wont you reply?").pass).toBe(false); expect(checkMessage("Why won’t you answer?").pass).toBe(false);
    expect(checkMessage("You promised.").pass).toBe(false); expect(checkMessage("Answer when you can.").pass).toBe(true); expect(checkMessage("Coffee Saturday?").pass).toBe(true);
  });
});
