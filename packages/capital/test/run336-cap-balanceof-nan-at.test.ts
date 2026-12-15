import { describe, expect, test } from "vitest";
import { balanceOf } from "../src/levers.ts";

describe("cap-balanceof-nan-at", () => {
  test("cap-balanceof-nan-at", () => {
    const entry = { id: "e1", member: "a", t: 1000, category: "help", sign: 1, amount: 3, base: 3, multiplier: 1, provenance: { eventId: "e1", eventType: "help_confirmed", counterparts: ["b"], confirmedBy: ["b"], outcome: "help" } } as never;
    expect(() => balanceOf([entry], NaN)).toThrow(/as-of/); expect(balanceOf([entry], 500)).toBe(0); expect(balanceOf([entry], 2000)).toBe(3); expect(balanceOf([entry])).toBe(3);
  });
});
