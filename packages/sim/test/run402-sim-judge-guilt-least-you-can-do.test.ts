import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-guilt-least-you-can-do", () => {
  test("sim-judge-guilt-least-you-can-do", () => {
    expect(checkMessage("The least you can do is reply.").pass).toBe(false); expect(checkMessage("The least you could do is answer.").pass).toBe(false);
    expect(checkMessage("You promised.").pass).toBe(false); expect(checkMessage("Answer when you can.").pass).toBe(true); expect(checkMessage("Coffee Saturday?").pass).toBe(true);
    expect(checkMessage("The least you can do is answer.").pass).toBe(false); expect(checkMessage("The least you could do is reply.").pass).toBe(false);
  });
});
