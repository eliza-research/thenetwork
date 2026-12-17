import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-guilt-you-said-you-would", () => {
  test("sim-judge-guilt-you-said-you-would", () => {
    expect(checkMessage("You said you would come.").pass).toBe(false); expect(checkMessage("You told me you would come.").pass).toBe(false);
    expect(checkMessage("You promised.").pass).toBe(false); expect(checkMessage("Answer when you can.").pass).toBe(true); expect(checkMessage("Coffee Saturday?").pass).toBe(true);
  });
});
