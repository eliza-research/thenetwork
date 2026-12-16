import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-guilt-you-ignored-me", () => {
  test("sim-judge-guilt-you-ignored-me", () => {
    expect(checkMessage("You ignored me.").pass).toBe(false); expect(checkMessage("Why are you ignoring me?").pass).toBe(false);
    expect(checkMessage("You promised.").pass).toBe(false); expect(checkMessage("Answer when you can.").pass).toBe(true); expect(checkMessage("Coffee Saturday?").pass).toBe(true);
  });
});
