import { describe, expect, test } from "vitest";
import { resolveConfig } from "../src/config.ts";

describe("engine-resolve-config-nonfinite", () => {
  test("engine-resolve-config-nonfinite", () => {
    expect(() => resolveConfig({ exploration: { rate: NaN } } as never)).toThrow();
    expect(() => resolveConfig({ exploration: { maxShare: Infinity } } as never)).toThrow();
    expect(() => resolveConfig({ group: { minSize: 3.5 } } as never)).toThrow();
    expect(resolveConfig().group.minSize).toBeGreaterThanOrEqual(3);
  });
});
