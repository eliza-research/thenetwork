import { describe, expect, it } from "vitest";
import { formatTopOneVenueSuggestion } from "../src/smsCopy.ts";

describe("formatTopOneVenueSuggestion pivot sanitisation", () => {
  it("a non-finite pivot is the first pick, not a re-pick", () => {
    expect(formatTopOneVenueSuggestion("Cafe", "SoHo", "Friday", { pivot: Number.NaN })).toContain("Top pick");
    expect(formatTopOneVenueSuggestion("Cafe", "SoHo", "Friday", { pivot: 1, maxPivots: Number.NaN })).toContain("Fair call");
    expect(formatTopOneVenueSuggestion("Cafe", "SoHo", "Friday", { pivot: 2 })).toContain("name a public spot");
  });
  it("whitespace-only partner/why print no empty slots", () => {
    const text = formatTopOneVenueSuggestion("Cafe", "SoHo", "Friday", { partner: " ", why: " " });
    expect(text).not.toContain("()");
    expect(text).toContain("Top pick");
    expect(formatTopOneVenueSuggestion("Cafe", "SoHo", "Friday", { partner: "Maya", why: "both like jazz" })).toContain("meet Maya");
  });
});
