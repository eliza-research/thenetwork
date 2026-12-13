import { describe, expect, test } from "vitest";
import { RELAY_LIMITS, RELAY_WORDING } from "../src/relay.ts";

describe("relay limits/wording freeze", () => {
  test("the limits, burst window and wording are frozen", () => {
    expect(Object.isFrozen(RELAY_LIMITS)).toBe(true);
    expect(Object.isFrozen(RELAY_LIMITS.burst)).toBe(true);
    expect(Object.isFrozen(RELAY_WORDING)).toBe(true);
    expect(() => (RELAY_LIMITS as { teenDaily: number }).teenDaily = 999).toThrow();
    expect(RELAY_LIMITS.teenDaily).toBe(10);
    expect(RELAY_WORDING.text("Ana", "hi")).toContain("Ana");
  });
});
