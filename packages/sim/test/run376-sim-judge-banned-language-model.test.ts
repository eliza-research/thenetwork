import { describe, expect, test } from "vitest";
import { checkMessage, hasPausePath } from "../src/judge/rules.ts";

describe("sim-judge-banned-language-model", () => {
  test("sim-judge-banned-language-model", () => {
    expect(checkMessage("As a language model, coffee Saturday.").pass).toBe(false); expect(checkMessage("Dear member, coffee Saturday.").pass).toBe(false);
    expect(checkMessage("As an AI language model, coffee.").pass).toBe(false); expect(checkMessage("Coffee Saturday?").pass).toBe(true);
  });
});
