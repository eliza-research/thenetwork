import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-tomato-veto", () => {
  test("cap-view-plural-tomato-veto", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "tomato"), entry("e2", "tomato")])).toContain("2 tomatoes");
    expect(whatYouBuilt([entry("e3", "veto"), entry("e4", "veto")])).toContain("2 vetoes");
    expect(whatYouBuilt([entry("e5", "Tomato"), entry("e6", "Tomato")])).toContain("2 Tomatoes");
    expect(whatYouBuilt([entry("e7", "tomato")])).toContain("a tomato");
    expect(whatYouBuilt([entry("e8", "API"), entry("e9", "API")])).toContain("2 APIs");
    expect(whatYouBuilt([entry("e10", "New York"), entry("e11", "New York")])).toContain("2 New Yorks");
    expect(whatYouBuilt([entry("e12", "university")])).toContain("a university");
    expect(whatYouBuilt([entry("e13", "apple")])).toContain("an apple");
  });
});
