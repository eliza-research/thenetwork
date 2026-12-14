import { describe, expect, test } from "vitest";
import { deadlineFor, timeoutFor } from "../src/llm.ts";

describe("core-llm-timeout-hook-invalid", () => {
  test("core-llm-timeout-hook-invalid", () => {
    expect(timeoutFor({ timeoutMs: Number.NaN, env: {} } as never)).toBe(60000); expect(timeoutFor({ timeoutMs: -1, env: {} } as never)).toBe(60000); expect(deadlineFor({ deadlineMs: Number.NaN, env: {} } as never)).toBe(180000);
    expect(timeoutFor({ timeoutMs: 0, env: {} } as never)).toBe(0); expect(timeoutFor({ timeoutMs: 1500.9, env: {} } as never)).toBe(1500); expect(timeoutFor({ env: { LLM_TIMEOUT_MS: "2000" } } as never)).toBe(2000);
  });
});
