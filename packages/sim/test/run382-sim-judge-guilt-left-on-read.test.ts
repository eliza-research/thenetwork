import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-guilt-left-on-read", () => {
  test("sim-judge-guilt-left-on-read", () => {
    expect(checkMessage("You left me on read.").pass).toBe(false); expect(checkMessage("No reply yet.").pass).toBe(false);
    expect(checkMessage("You promised.").pass).toBe(false); expect(checkMessage("Answer when you can.").pass).toBe(true); expect(checkMessage("Coffee Saturday?").pass).toBe(true);
  });
});
