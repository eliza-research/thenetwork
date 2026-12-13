import { describe, expect, test } from "vitest";
import { VenueManager } from "../src/venue-manager.ts";
describe("VenueManager organic mention slugify", () => {
  test("diacritics and apostrophes fold into the slug", () => {
    const vm = new VenueManager({ seedVenues: [] });
    expect(vm.recordOrganicMention("nyc", "Café Münchën", "Williamsburg").id).toBe("org-nyc-cafe-munchen");
    expect(vm.recordOrganicMention("nyc", "Joe's Pizza", "Williamsburg").id).toBe("org-nyc-joes-pizza");
    expect(vm.recordOrganicMention("nyc", "Blue Bottle Coffee", "Williamsburg").id).toBe("org-nyc-blue-bottle-coffee");
  });
  test("a truncated slug does not end in a hyphen", () => {
    const vm = new VenueManager({ seedVenues: [] });
    const id = vm.recordOrganicMention("nyc", `${"a".repeat(47)} bbbb`, "Williamsburg").id;
    expect(id.endsWith("-")).toBe(false);
  });
});
