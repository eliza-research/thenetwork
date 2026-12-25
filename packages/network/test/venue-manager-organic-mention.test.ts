import { describe, expect, it } from "vitest";
import { feedbackOf } from "../src/classify.ts";
import { VenueManager } from "../src/venue-manager.ts";

describe("VenueManager.recordOrganicMention non-ASCII and collision handling", () => {
  it("creates distinct organic venues for different non-ASCII names in the same city", () => {
    const vm = new VenueManager({ seedVenues: [] });
    const jp = vm.recordOrganicMention("nyc", "カフェ東京", "SoHo");
    const ru = vm.recordOrganicMention("nyc", "Кофемания", "Chelsea");

    expect(jp.id).not.toBe(ru.id);
    expect(jp.id).toMatch(/^org-nyc-[a-z0-9-]+$/);
    expect(ru.id).toMatch(/^org-nyc-[a-z0-9-]+$/);
    expect(jp.name).toBe("カフェ東京");
    expect(ru.name).toBe("Кофемания");
    expect(vm.count("nyc")).toBe(2);
  });

  it("deduplicates repeated mentions of the same non-ASCII venue name (case- and whitespace-insensitively)", () => {
    const vm = new VenueManager({ seedVenues: [] });
    const first = vm.recordOrganicMention("nyc", "Кофемания", "Chelsea");
    const second = vm.recordOrganicMention("nyc", "  кофемания  ", "SoHo");

    expect(second.id).toBe(first.id);
    expect(vm.count("nyc")).toBe(1);
  });

  it("distinguishes mixed ASCII + non-ASCII venue names that share an ASCII prefix", () => {
    const vm = new VenueManager({ seedVenues: [] });
    const tokyo = vm.recordOrganicMention("nyc", "Bar 東京", "East Village");
    const osaka = vm.recordOrganicMention("nyc", "Bar 大阪", "East Village");

    expect(tokyo.id).not.toBe(osaka.id);
    expect(vm.count("nyc")).toBe(2);
  });

  it("keeps existing ASCII and Latin diacritic slug deduplication intact", () => {
    const vm = new VenueManager({ seedVenues: [] });
    const first = vm.recordOrganicMention("sf", "Blue Bottle Coffee", "Hayes Valley");
    const second = vm.recordOrganicMention("sf", "Blue-Bottle Coffee", "Mission");
    const cafe1 = vm.recordOrganicMention("sf", "Café Flore", "Castro");
    const cafe2 = vm.recordOrganicMention("sf", "Cafe Flore", "Castro");

    expect(second.id).toBe(first.id);
    expect(first.id).toBe("org-sf-blue-bottle-coffee");
    expect(cafe2.id).toBe(cafe1.id);
    expect(cafe1.id).toBe("org-sf-cafe-flore");
    expect(vm.count("sf")).toBe(2);
  });

  it("extracts and records distinct non-ASCII and mixed venue names through feedbackOf", () => {
    for (const pair of [
      ["カフェ東京", "Кофемания"],
      ["Bar 東京", "Bar 大阪"],
      ["Café Flore", "Blue Bottle Coffee"],
    ] as const) {
      const vm = new VenueManager({ seedVenues: [] });
      const recorded = pair.map(name => {
        const mention = feedbackOf(`We went to ${name}.`).venue?.mentionedVenue;
        return mention ? vm.recordOrganicMention("nyc", mention, "SoHo").name : undefined;
      });
      expect(recorded).toEqual([...pair]);
      expect(vm.count("nyc")).toBe(2);
    }
    expect(feedbackOf("We went to a coffee shop.").venue?.mentionedVenue).toBeUndefined();
  });
});
