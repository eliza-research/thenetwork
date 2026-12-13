import { describe, expect, test } from "vitest";
import { MINOR_OVERNIGHT, inMemberQuietHours } from "../src/attention.ts";

describe("minor overnight window is frozen", () => {
  test("rewriting the export does not remove overnight quiet hours for a minor", () => {
    expect(Object.isFrozen(MINOR_OVERNIGHT)).toBe(true);
    try { (MINOR_OVERNIGHT as [number, number])[0] = 0; } catch { /* frozen */ }
    try { (MINOR_OVERNIGHT as [number, number])[1] = 0; } catch { /* frozen */ }
    expect([...MINOR_OVERNIGHT]).toEqual([22, 7]);
    const member = { tz: "America/New_York", quietHours: [0, 0], age: 15 } as never;
    expect(inMemberQuietHours(member, Date.UTC(2026, 0, 6, 4, 0))).toBe(true);
  });
});
