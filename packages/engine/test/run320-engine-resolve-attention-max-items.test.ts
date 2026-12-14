import { describe, expect, test } from "vitest";
import { resolveAttention } from "../src/config.ts";

describe("engine-resolve-attention-max-items", () => {
  test("engine-resolve-attention-max-items", () => {
    expect(() => resolveAttention({ maxItems: { normal: -1 } } as never)).toThrow();
    expect(() => resolveAttention({ maxItems: { normal: NaN } } as never)).toThrow();
    expect(() => resolveAttention({ maxItems: { normal: 2.5 } } as never)).toThrow();
    expect(resolveAttention().maxItems.normal).toBe(3);
  });
});
