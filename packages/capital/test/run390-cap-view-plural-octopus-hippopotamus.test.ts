import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-octopus-hippopotamus", () => {
  test("cap-view-plural-octopus-hippopotamus", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "octopus"), entry("e2", "octopus")])).toContain("2 octopuses");
    expect(whatYouBuilt([entry("e3", "hippopotamus"), entry("e4", "hippopotamus")])).toContain("2 hippopotamuses");
    expect(whatYouBuilt([entry("e5", "Octopus"), entry("e6", "Octopus")])).toContain("2 Octopuses");
    expect(whatYouBuilt([entry("e7", "octopus")])).toContain("an octopus");
    expect(whatYouBuilt([entry("e8", "API"), entry("e9", "API")])).toContain("2 APIs");
    expect(whatYouBuilt([entry("e10", "New York"), entry("e11", "New York")])).toContain("2 New Yorks");
    expect(whatYouBuilt([entry("e12", "university")])).toContain("a university");
    expect(whatYouBuilt([entry("e13", "apple")])).toContain("an apple");
  });
});
