import { describe, expect, test } from "vitest";
import { formatTopOneVenueSuggestion } from "../src/smsCopy.ts";
describe("formatTopOneVenueSuggestion blank slots", () => {
  test("blank partner and why drop their slots, real ones stay", () => {
    const blank = formatTopOneVenueSuggestion("Cafe", "LES", "Sat", { partner: "  ", why: " ? " });
    expect(blank).not.toContain("()");
    expect(blank).not.toContain("meet  ");
    expect(blank).toContain("Cafe");
    const real = formatTopOneVenueSuggestion("Cafe", "LES", "Sat", { partner: "Maya", why: "both like jazz" });
    expect(real).toContain("meet Maya");
    expect(real).toContain("(both like jazz)");
  });
});
