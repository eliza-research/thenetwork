import { describe, expect, test } from "vitest";
import { detectGaming } from "../src/detect.ts";

describe("cap-detect-zero-amount", () => {
  test("cap-detect-zero-amount", () => {
    const help = (id: string, member: string, confirmer: string, amount: number) => ({ id, member, t: 1000, category: "help", sign: 1, amount, base: 3, multiplier: 1, provenance: { eventId: id, eventType: "help_confirmed", counterparts: [confirmer], confirmedBy: [confirmer], outcome: "help" } }) as never;
    const ring = (amount: number) => [...Array.from({ length: 5 }, (_, i) => help(`a${i}`, "a", "b", amount)), ...Array.from({ length: 5 }, (_, i) => help(`b${i}`, "b", "a", 3))];
    expect(detectGaming(ring(0), 2000).filter(f => f.kind === "reciprocal_ring")).toEqual([]);
    expect(detectGaming(ring(3), 2000).some(f => f.kind === "reciprocal_ring")).toBe(true);
  });
});
