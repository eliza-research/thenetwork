import { describe, expect, test } from "vitest";
import { balanceOf } from "../src/levers.ts";

describe("cap-balanceof-sign-mismatch", () => {
  test("cap-balanceof-sign-mismatch", () => {
    const entry = (sign: number, amount: number) => ({ id: `${sign}:${amount}`, member: "a", t: 1, category: "abuse", sign, amount, base: amount, multiplier: 1, provenance: { eventId: "e", eventType: "abuse_confirmed", counterparts: [], confirmedBy: [], outcome: "abuse" } }) as never;
    expect(balanceOf([entry(-1, 5)])).toBe(-5);
    expect(balanceOf([entry(-1, -5)])).toBe(-5);
    expect(balanceOf([entry(1, 5)])).toBe(5);
  });
});
