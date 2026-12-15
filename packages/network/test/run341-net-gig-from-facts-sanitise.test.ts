import { describe, expect, test } from "vitest";
import { gigFromFacts } from "../src/gigs.ts";

describe("net-gig-from-facts-sanitise", () => {
  test("net-gig-from-facts-sanitise", () => {
    const intent = { id: "g1", memberId: "owner", objective: "Gig: Move boxes", category: "professional", status: "active", createdAt: 1000 } as never;
    const facet = { id: "f1", memberId: "owner", kind: "fact", value: "gig", scope: "shareable", provenance: "said", confidence: 1, tags: ["peon:posting:g1", "peon:mode:teleport", "peon:openings:-2.5", "peon:must:packing:1", "peon:must:packing:2", "peon:gig_rate:hourly:-500--100"] } as never;
    const gig = gigFromFacts(intent, [facet]);
    expect(gig.mode).toBe("onsite"); expect(gig.slots).toBe(1); expect(gig.skills).toEqual(["packing"]);
    expect(gig.rateMinCents).toBeGreaterThanOrEqual(0); expect(gig.rateMaxCents).toBeGreaterThanOrEqual(gig.rateMinCents);
    const nonFiniteMax = gigFromFacts(intent, [{ ...facet, tags: ["peon:posting:g1", "peon:gig_rate:hourly:500-Infinity"] } as never]);
    expect(nonFiniteMax.rateMinCents).toBe(500); expect(nonFiniteMax.rateMaxCents).toBe(500);
  });
});
