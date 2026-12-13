import { describe, expect, test } from "vitest";
import { FRONTIER_PROVIDERS, LLM_TRANSPORT_ERRORS, PROVIDERS } from "../src/llm.ts";

describe("llm transport errors / providers freeze", () => {
  test("all three lists are frozen", () => {
    expect(Object.isFrozen(LLM_TRANSPORT_ERRORS)).toBe(true);
    expect(Object.isFrozen(PROVIDERS)).toBe(true);
    expect(Object.isFrozen(FRONTIER_PROVIDERS)).toBe(true);
    expect(() => (FRONTIER_PROVIDERS as string[]).push("self_hosted")).toThrow();
    expect(FRONTIER_PROVIDERS).toEqual(["surplus", "openai"]);
  });
});
