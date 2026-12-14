import { describe, expect, test } from "vitest";
import { vouchCapacity } from "../src/levers.ts";

describe("capital-vouch-capacity-distinct-invitees", () => {
  test("capital-vouch-capacity-distinct-invitees", () => {
    const entries = [{ id: "v1", t: 10, category: "vouch", provenance: { counterparts: ["a"], confirmedBy: [] } }, { id: "v2", t: 11, category: "vouch", provenance: { counterparts: ["a"], confirmedBy: [] } }] as never; const single = [{ id: "v1", t: 10, category: "vouch", provenance: { counterparts: ["a"], confirmedBy: [] } }] as never; expect(vouchCapacity(entries, 20)).toBe(vouchCapacity(single, 20));
    const entries2 = [{ id: "v1", t: 10, category: "vouch", provenance: { counterparts: ["a"], confirmedBy: [] } }, { id: "v2", t: 11, category: "vouch", provenance: { counterparts: ["b"], confirmedBy: [] } }] as never; const single2 = [{ id: "v1", t: 10, category: "vouch", provenance: { counterparts: ["a"], confirmedBy: [] } }] as never; expect(vouchCapacity(entries2, 20)).toBeGreaterThan(vouchCapacity(single2, 20));
  });
});
