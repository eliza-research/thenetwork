import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-grotto-flamingo", () => {
  test("cap-view-plural-grotto-flamingo", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "grotto"), entry("e2", "grotto")])).toContain("2 grottoes");
    expect(whatYouBuilt([entry("e3", "flamingo"), entry("e4", "flamingo")])).toContain("2 flamingoes");
    expect(whatYouBuilt([entry("e5", "Grotto"), entry("e6", "Grotto")])).toContain("2 Grottoes");
    expect(whatYouBuilt([entry("e7", "grotto")])).toContain("a grotto");
    expect(whatYouBuilt([entry("e8", "API"), entry("e9", "API")])).toContain("2 APIs");
    expect(whatYouBuilt([entry("e10", "New York"), entry("e11", "New York")])).toContain("2 New Yorks");
    expect(whatYouBuilt([entry("e12", "university")])).toContain("a university");
    expect(whatYouBuilt([entry("e13", "apple")])).toContain("an apple");
  });
});
