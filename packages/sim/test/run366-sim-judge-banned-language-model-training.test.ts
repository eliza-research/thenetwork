import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-banned-language-model-training", () => {
  test("sim-judge-banned-language-model-training", () => {
    expect(checkMessage("as a language model, coffee Saturday").pass).toBe(false); expect(checkMessage("based on my training data, coffee").pass).toBe(false);
    expect(checkMessage("as an ai language model, coffee").pass).toBe(false); expect(checkMessage("see you at the park").pass).toBe(true);
  });
});
