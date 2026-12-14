import { describe, expect, test } from "vitest";
import { detectGaming } from "../src/detect.ts";

describe("cap-detect-blank-confirmer", () => {
  test("cap-detect-blank-confirmer", () => {
    const NOW = 10000000; const help = (id: string, member: string, confirmedBy: string[]) => ({ id, member, t: NOW - 1000, category: "help", sign: 1, amount: 1, base: 1, multiplier: 1, provenance: { eventId: id, eventType: "help_confirmed", counterparts: confirmedBy, confirmedBy, outcome: "help" } }) as never; const entries = Array.from({ length: 5 }, (_, i) => help("m-" + i, "m", [""])); expect(detectGaming(entries, NOW)).toEqual([]);
    const ring = Array.from({ length: 5 }, (_, i) => [help("a-" + i, "a", ["b"]), help("b-" + i, "b", ["a"])]).flat(); expect(detectGaming(ring, NOW).length).toBeGreaterThan(0);
  });
});
