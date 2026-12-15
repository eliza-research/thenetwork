import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("validateUnderstood spend tier spelling", () => {
  test("a respelled spend tier reads like the exact tier", () => {
    expect(validateUnderstood({ spendTier: " Low " }).spendTier).toBe("low");
    expect(validateUnderstood({ spendTier: "MODERATE" }).spendTier).toBe("moderate");
    expect(validateUnderstood({ spendTier: "low" }).spendTier).toBe("low");
    expect(validateUnderstood({ spendTier: null }).spendTier).toBeUndefined();
  });

  test("an unknown spend tier still rejects the reply", () => {
    expect(() => validateUnderstood({ spendTier: "cheap" })).toThrow("bad_spend_tier");
  });
});
