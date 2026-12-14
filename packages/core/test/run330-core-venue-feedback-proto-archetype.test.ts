import { describe, expect, test } from "vitest";
import { applyVenueFeedback } from "../src/venues.ts";

describe("core-venue-feedback-proto-archetype", () => {
  test("core-venue-feedback-proto-archetype", () => {
    const venue = { status: "active", closureReports: 0, quarantinedUntil: undefined, lastVerifiedAt: 0, personaPriors: { default: { alpha: 4, beta: 2 } } } as never; const out = applyVenueFeedback(venue, ["__proto__"], { outcome: "great", reportedClosed: false } as never, 1000); expect(Object.hasOwn(out.personaPriors, "__proto__")).toBe(true); expect(out.personaPriors["__proto__"]).toEqual({ alpha: 6, beta: 2 });
    const out2 = applyVenueFeedback(venue, ["keen"], { outcome: "great", reportedClosed: false } as never, 1000); expect(out2.personaPriors.keen).toEqual({ alpha: 6, beta: 2 }); expect(out2.personaPriors.default).toEqual({ alpha: 6, beta: 2 });
  });
});
