import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("extract-spendtier-spelling", () => {
  test("extract-spendtier-spelling", () => {
    expect(validateUnderstood({ spendTier: " Free " }).spendTier).toBe("free");
  });
});
