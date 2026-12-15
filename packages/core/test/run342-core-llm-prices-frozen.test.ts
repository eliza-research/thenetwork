import { describe, expect, test } from "vitest";
import { OPENAI_PRICES, priceFor } from "../src/llm.ts";

describe("core-llm-prices-frozen", () => {
  test("core-llm-prices-frozen", () => {
    { expect(Object.isFrozen(OPENAI_PRICES)).toBe(true); expect(Object.isFrozen(priceFor("gpt-6-luna"))).toBe(true); }
    { expect(priceFor("gpt-6-luna")?.input).toBe(0.1); }
  });
});
