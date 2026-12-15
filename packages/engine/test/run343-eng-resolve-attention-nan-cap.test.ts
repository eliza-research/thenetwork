import { describe, expect, test } from "vitest";
import { resolveAttention } from "../src/config.ts";

describe("eng-resolve-attention-nan-cap", () => {
  test("eng-resolve-attention-nan-cap", () => {
    expect(() => resolveAttention({ caps: { normal: { limit: Number.NaN } } } as never)).toThrow("finite");
    expect(() => resolveAttention({ maxItems: { normal: Number.NaN } } as never)).toThrow("finite");
    expect(resolveAttention().caps.normal.limit).toBeGreaterThan(0);
  });
});
