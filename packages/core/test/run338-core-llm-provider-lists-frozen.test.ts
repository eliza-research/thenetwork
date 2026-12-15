import { describe, expect, test } from "vitest";
import { FRONTIER_PROVIDERS, LLM_TRANSPORT_ERRORS, PROVIDERS } from "../src/llm.ts";

describe("core-llm-provider-lists-frozen", () => {
  test("core-llm-provider-lists-frozen", () => {
    expect(Object.isFrozen(LLM_TRANSPORT_ERRORS)).toBe(true); expect(Object.isFrozen(PROVIDERS)).toBe(true); expect(Object.isFrozen(FRONTIER_PROVIDERS)).toBe(true);
    expect(PROVIDERS).toContain("openai"); expect(FRONTIER_PROVIDERS).not.toContain("self_hosted");
  });
});
