import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-wharf-turf", () => {
  test("cap-view-plural-wharf-turf", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "wharf"), entry("e2", "wharf")])).toContain("2 wharves");
    expect(whatYouBuilt([entry("e3", "turf"), entry("e4", "turf")])).toContain("2 turves");
    expect(whatYouBuilt([entry("e5", "Wharf"), entry("e6", "Wharf")])).toContain("2 Wharves");
    expect(whatYouBuilt([entry("e7", "wharf")])).toContain("a wharf");
    expect(whatYouBuilt([entry("e8", "API"), entry("e9", "API")])).toContain("2 APIs");
    expect(whatYouBuilt([entry("e10", "New York"), entry("e11", "New York")])).toContain("2 New Yorks");
    expect(whatYouBuilt([entry("e12", "university")])).toContain("a university");
    expect(whatYouBuilt([entry("e13", "apple")])).toContain("an apple");
  });
});
