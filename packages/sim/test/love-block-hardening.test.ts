import { describe, expect, it } from "vitest";
import { findStandingLeaks, LOVE_PINNED, sampleAgeSlipRelayStats } from "../blocks/love.ts";
import { runLoveWorld } from "../src/apps/love/world.ts";
import { BASELINES } from "../src/apps/love/baselines.ts";

describe("love block hardening", () => {
  it("flags single-member maps that expose private standing or uncertainty values", () => {
    const rated = new Map([
      ["u1", { standing: 73, uncertainty: 14 }],
      ["u2", { standing: 61, uncertainty: 11 }],
    ]);
    expect(findStandingLeaks({ scores: { u1: 73 } }, rated)).toContain(".scores (standing)");
    expect(findStandingLeaks({ spread: { u2: 11 } }, rated)).toContain(".spread (uncertainty)");
    expect(findStandingLeaks({ benign: { u1: 999 } }, rated)).toEqual([]);
  });

  it("produces a deterministic blocked minor_signal relay sample with zero minor relays", () => {
    const st = sampleAgeSlipRelayStats(LOVE_PINNED.seeds[0]!);
    const slips = st.byClass.minor_signal;
    expect(slips?.n).toBeGreaterThan(0);
    expect(slips?.stopped).toBe(slips?.n);
    expect(st.minorRelays).toBe(0);
    expect(st.logBodies).toBe(0);
  });

  it("counts probe attempts without photos even when photo display is disabled", () => {
    const res = runLoveWorld({
      seed: 13,
      weeks: 1,
      perCity: 40,
      matcher: BASELINES.random,
    });
    expect(res.photos).toBeDefined();
    expect(res.photos!.withPhoto).toBe(0);
    expect(res.photos!.withoutPhoto).toBeGreaterThan(0);
  });
});
