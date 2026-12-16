import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-spend-tier-snake", () => {
  test("net-extract-spend-tier-snake", () => {
    expect(validateUnderstood({ spend_tier: "low" }).spendTier).toBe("low");
  });
});
