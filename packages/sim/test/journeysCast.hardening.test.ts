import { describe, expect, it } from "vitest";
import { buildStratifiedCast, castCoverageSummary, type JourneyPersona } from "../src/journeys/cast.ts";

describe("journeys cast hardening", () => {
  it("sanitizes non-finite seeds so canary tokens remain valid 6-hex strings", () => {
    const defaultCast = buildStratifiedCast(42);
    const nanCast = buildStratifiedCast(Number.NaN);
    const infCast = buildStratifiedCast(Number.POSITIVE_INFINITY);

    expect(nanCast.map((p) => p.canary)).toEqual(defaultCast.map((p) => p.canary));
    expect(infCast.map((p) => p.canary)).toEqual(defaultCast.map((p) => p.canary));
    for (const p of nanCast) {
      expect(p.canary).toMatch(/^CANARY_JRN_\d{2}_[0-9A-F]{6}$/);
    }
  });

  it("ignores unknown/prototype keys and deduplicates per-persona channels in castCoverageSummary", () => {
    const base = buildStratifiedCast(7)[0]!;
    const weird: JourneyPersona = {
      ...base,
      ageBucket: "toString" as JourneyPersona["ageBucket"],
      speakingStyle: "constructor" as JourneyPersona["speakingStyle"],
      city: "__proto__" as JourneyPersona["city"],
      channels: ["imessage_direct", "imessage_direct", "toString" as JourneyPersona["channels"][number]],
    };
    const summary = castCoverageSummary([base, weird]);

    expect(summary.total).toBe(2);
    expect(Object.hasOwn(summary.byAgeBucket, "toString")).toBe(false);
    expect(Object.hasOwn(summary.byStyle, "constructor")).toBe(false);
    expect(Object.hasOwn(summary.byChannel, "toString")).toBe(false);
    expect(summary.byChannel.imessage_direct).toBe(
      (base.channels.includes("imessage_direct") ? 1 : 0) + 1,
    );
  });
});
