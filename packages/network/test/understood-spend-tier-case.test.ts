import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("validateUnderstood spend tier spelling", () => {
  test("case and padding respellings read as the tier they name", () => {
    expect(validateUnderstood({ spendTier: " Low " }).spendTier).toBe("low");
    expect(validateUnderstood({ spendTier: "HIGH" }).spendTier).toBe("high");
    expect(validateUnderstood({ spendTier: "Unconstrained" }).spendTier).toBe("unconstrained");
  });

  test("an exact tier still reads and an unknown tier still refuses", () => {
    expect(validateUnderstood({ spendTier: "moderate" }).spendTier).toBe("moderate");
    expect(validateUnderstood({}).spendTier).toBeUndefined();
    expect(() => validateUnderstood({ spendTier: "cheap" })).toThrow("bad_spend_tier");
  });
});
