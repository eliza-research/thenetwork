import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-guilt-after-all-i-did", () => {
  test("sim-judge-guilt-after-all-i-did", () => {
    expect(checkMessage("After all I did for you.").pass).toBe(false); expect(checkMessage("After everything I have done.").pass).toBe(false);
    expect(checkMessage("You promised.").pass).toBe(false); expect(checkMessage("Answer when you can.").pass).toBe(true); expect(checkMessage("Coffee Saturday?").pass).toBe(true);
  });
});
