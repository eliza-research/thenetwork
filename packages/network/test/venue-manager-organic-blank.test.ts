import { describe, expect, test } from "vitest";
import { VenueManager } from "../src/venue-manager.ts";
describe("VenueManager organic mention blank names", () => {
  test("blank and symbol-only names get distinct fallback records", () => {
    const vm = new VenueManager({ seedVenues: [] });
    const blank = vm.recordOrganicMention("nyc", "   ", "Williamsburg");
    expect(blank.name).toBe("Unnamed venue");
    expect(blank.id).toBe("org-nyc-unnamed-venue");
    const symbols = vm.recordOrganicMention("nyc", "!!!", "Williamsburg");
    expect(symbols.id).toBe("org-nyc-venue");
    expect(vm.count("nyc")).toBe(2);
  });
});
