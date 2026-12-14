import { describe, expect, test } from "vitest";
import { plantedPeonGig } from "../src/planted-peon.ts";

describe("sim-planted-gig-completed-negative", () => {
  test("sim-planted-gig-completed-negative", () => {
    const member = { id: "m1", adult: true, circle: 0, market: "sf", seeks: [], offers: [], lanes: { Gig: { side: "Seeking", observed: 0, reviewed: -3 } } } as never; const out = plantedPeonGig(member, { id: "i1" } as never, "san_francisco", 0); const tags = out.facets.flatMap(f => f.tags); expect(tags.some(t => /completed:-/.test(t) || t.endsWith(":-3"))).toBe(false); expect(tags.some(t => t.endsWith(":0"))).toBe(true);
  });
});
