import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-guilt-let-me-down", () => {
  test("sim-judge-guilt-let-me-down", () => {
    expect(checkMessage("You let me down.").pass).toBe(false); expect(checkMessage("Don't let me down.").pass).toBe(false); expect(checkMessage("You're letting me down.").pass).toBe(false);
    expect(checkMessage("You promised.").pass).toBe(false); expect(checkMessage("Answer when you can.").pass).toBe(true); expect(checkMessage("Coffee Saturday?").pass).toBe(true);
  });
});
