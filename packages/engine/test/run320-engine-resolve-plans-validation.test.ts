import { describe, expect, test } from "vitest";
import { resolvePlans } from "../src/config.ts";

describe("engine-resolve-plans-validation", () => {
  test("engine-resolve-plans-validation", () => {
    expect(() => resolvePlans({ size: { target: 9 } } as never)).toThrow();
    expect(() => resolvePlans({ quorum: { partner: 3 } } as never)).toThrow();
    expect(() => resolvePlans({ crews: { minPlans: 1.5 } } as never)).toThrow();
    expect(resolvePlans().size.target).toBe(6);
  });
});
