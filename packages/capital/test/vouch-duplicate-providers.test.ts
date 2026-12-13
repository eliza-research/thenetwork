import { describe, expect, it } from "vitest";
import { detectGaming } from "../src/detect.ts";
const NOW = 10_000_000;
const vouch = (id: string, member: string, counterparts: string[], confirmedBy: string[]) => ({
  id, member, t: NOW - 1000, sign: 1, base: 1, category: "vouch",
  provenance: { eventId: id, eventType: "vouch", counterparts, confirmedBy },
});
describe("detectGaming vouch providers", () => {
  it("counts a duplicated provider once", () => {
    const flags = detectGaming([
      vouch("v1", "a", ["b"], ["p", "p"]),
      vouch("v2", "p", ["c"], ["a"]),
    ] as never, NOW);
    const counts = flags.filter(f => f.kind === "vouch_ring").map(f => f.evidence.providers);
    expect(counts.length).toBeGreaterThan(0);
    expect(Math.max(...counts)).toBe(1);
  });
});
