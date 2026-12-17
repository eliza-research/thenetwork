import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-guilt-waited-all-day", () => {
  test("sim-judge-guilt-waited-all-day", () => {
    expect(checkMessage("I waited all day for you.").pass).toBe(false); expect(checkMessage("I stayed up waiting for you.").pass).toBe(false);
    expect(checkMessage("You promised.").pass).toBe(false); expect(checkMessage("Answer when you can.").pass).toBe(true); expect(checkMessage("Coffee Saturday?").pass).toBe(true);
  });
});
