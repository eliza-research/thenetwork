import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-buffalo-shrimp", () => {
  test("cap-view-plural-buffalo-shrimp", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "buffalo"), entry("e2", "buffalo")])).toContain("2 buffalo");
    expect(whatYouBuilt([entry("e3", "shrimp"), entry("e4", "shrimp")])).toContain("2 shrimp");
    expect(whatYouBuilt([entry("e5", "Buffalo"), entry("e6", "Buffalo")])).toContain("2 Buffalo");
    expect(whatYouBuilt([entry("e7", "buffalo")])).toContain("a buffalo");
    expect(whatYouBuilt([entry("e8", "API"), entry("e9", "API")])).toContain("2 APIs");
    expect(whatYouBuilt([entry("e10", "New York"), entry("e11", "New York")])).toContain("2 New Yorks");
    expect(whatYouBuilt([entry("e12", "university")])).toContain("a university");
    expect(whatYouBuilt([entry("e13", "apple")])).toContain("an apple");
  });
});
