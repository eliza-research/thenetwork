import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-banned-programmed-to", () => {
  test("sim-judge-banned-programmed-to", () => {
    expect(checkMessage("Im programmed to help with coffee.").pass).toBe(false); expect(checkMessage("I’m programmed to help.").pass).toBe(false); expect(checkMessage("I am programmed to help.").pass).toBe(false);
    expect(checkMessage("As an AI language model, coffee.").pass).toBe(false); expect(checkMessage("Coffee Saturday?").pass).toBe(true);
  });
});
