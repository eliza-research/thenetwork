import { describe, expect, test } from "vitest";
import { BT, isBusinessProxyTag, SAFETY, T } from "../src/packs/business/schema.ts";

describe("business tag tables freeze", () => {
  test("T, BT and SAFETY are frozen", () => {
    expect(Object.isFrozen(T)).toBe(true);
    expect(Object.isFrozen(BT)).toBe(true);
    expect(Object.isFrozen(SAFETY)).toBe(true);
    expect(() => (T as { proxy: string }).proxy = "x:").toThrow();
    expect(isBusinessProxyTag("peon:proxy:zip")).toBe(true);
    expect(SAFETY.scam).toBe("safety:scam_pattern");
  });
});
