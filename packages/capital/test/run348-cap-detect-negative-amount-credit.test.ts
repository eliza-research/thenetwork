import { describe, expect, test } from "vitest";
import { detectGaming } from "../src/detect.ts";

describe("cap-detect-negative-amount-credit", () => {
  test("cap-detect-negative-amount-credit", () => {
    const entry = (id: string) => ({ id, member: "a", t: 1000, category: "help", sign: 1, amount: -3, base: 3, multiplier: 1, provenance: { eventId: id, eventType: "help_confirmed", counterparts: ["b"], confirmedBy: ["b"], outcome: "help" } }) as never;
    const entries = ["e1", "e2", "e3", "e4", "e5", "e6"].map(entry);
    expect(detectGaming(entries, 2000).filter(f => f.kind === "reciprocal_ring")).toEqual([]);
  });
});
