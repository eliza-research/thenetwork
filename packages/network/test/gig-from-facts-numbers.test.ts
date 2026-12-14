import { describe, expect, test } from "vitest";
import { gigFromFacts } from "../src/gigs.ts";

const intent = { id: "g1", memberId: "m1", objective: "Gig: Move boxes", category: "professional", details: "peon:gig", horizonDays: 14, status: "active", createdAt: 1000 } as never;
const gig = (tags: string[]) => gigFromFacts(intent, [{ id: "f1", memberId: "m1", kind: "fact", value: "x", tags: ["peon:posting:g1", ...tags], scope: "matchable", provenance: "said", confidence: 1, validFrom: 1000 } as never]);

describe("gigFromFacts numeric tags", () => {
  test("a valid gig still parses", () => {
    const g = gig(["peon:gig_rate:hourly:2000-3000", "peon:openings:2", "peon:gig_window:1000-2000", "peon:must:sql:3", "peon:mode:remote"]);
    expect([g.rateMinCents, g.rateMaxCents, g.slots, g.windowStart, g.windowEnd]).toEqual([2000, 3000, 2, 1000, 2000]);
    expect(g.skills).toEqual(["sql"]);
    expect(g.mode).toBe("remote");
  });
  test("blank, reversed or fractional rate bounds are no rate", () => {
    for (const rate of ["hourly:-3000", "hourly:2000-", "hourly:3000-2000", "hourly:20.5-30", "hourly:abc-def", "hourly:2000-Infinity"]) {
      const g = gig([`peon:gig_rate:${rate}`]);
      expect([g.rateMinCents, g.rateMaxCents]).toEqual([0, 0]);
    }
  });
  test("slots must be a positive whole count", () => {
    for (const n of ["0", "-1", "2.5", "Infinity", "abc"]) expect(gig([`peon:openings:${n}`]).slots).toBe(1);
  });
  test("a reversed or blank-bound window is no window", () => {
    expect(gig(["peon:gig_window:2000-1000"]).windowStart).toBeUndefined();
    expect(gig(["peon:gig_window:-1000"]).windowStart).toBeUndefined();
    expect(gig(["peon:gig_window:1000-"]).windowStart).toBeUndefined();
  });
  test("skills dedupe canonically and mode reads canonically", () => {
    const g = gig(["peon:must:React:3", "peon:must:react:2", "peon:must: sql :1", "peon:mode:Remote"]);
    expect(g.skills).toEqual(["react", "sql"]);
    expect(g.mode).toBe("remote");
    expect(gig(["peon:mode:carrier_pigeon"]).mode).toBe("onsite");
  });
});
