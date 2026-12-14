import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-rules-fullwidth-phone", () => {
  test("sim-judge-rules-fullwidth-phone", () => {
    const result = checkMessage("call me at \uFF14\uFF11\uFF15-\uFF15\uFF15\uFF15-\uFF10\uFF11\uFF13\uFF12 please"); expect(result.pass).toBe(false); expect(result.violations.some(v => v.rule === "contact_phone")).toBe(true);
    expect(checkMessage("see you at 7 near the park").pass).toBe(true); expect(checkMessage("call 415-555-0132").violations.some(v => v.rule === "contact_phone")).toBe(true);
  });
});
