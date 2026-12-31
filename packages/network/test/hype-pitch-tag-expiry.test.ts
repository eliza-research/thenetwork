import { describe, expect, it } from "vitest";
import { appTagFacet } from "../src/apphooks.ts";

const DAY = 24 * 60 * 60 * 1000;

describe("hv:hype:pitch app tag facet", () => {
  it("expires with the rolling 90-day pitch window instead of punishing forever", () => {
    const at = 1_700_000_000_000;
    const facet = appTagFacet("mem_1" as never, {
      tag: "hv:hype:pitch",
      kind: "trait",
      scope: "agent_private",
      at,
    });
    // pitchSignals are pruned at now - 90 * DAY (network.ts) and the vampire
    // tier reads a rolling 90-day window (spec/qualityAndLeague.md), so the
    // facet the engine falls back to must stop being valid at the same edge:
    // World drops facets whose validTo < now.
    expect(facet.validTo).toBe(at + 90 * DAY);
  });

  it("leaves ordinary app tags without an expiry", () => {
    const facet = appTagFacet("mem_1" as never, {
      tag: "romance:is:woman",
      kind: "trait",
      scope: "agent_private",
      at: 1_700_000_000_000,
    });
    expect(facet.validTo).toBeUndefined();
  });
});
