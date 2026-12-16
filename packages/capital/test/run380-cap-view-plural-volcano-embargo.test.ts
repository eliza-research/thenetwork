import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-volcano-embargo", () => {
  test("cap-view-plural-volcano-embargo", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "volcano"), entry("e2", "volcano")])).toContain("2 volcanoes");
    expect(whatYouBuilt([entry("e3", "embargo"), entry("e4", "embargo")])).toContain("2 embargoes");
    expect(whatYouBuilt([entry("e5", "Volcano"), entry("e6", "Volcano")])).toContain("2 Volcanoes");
    expect(whatYouBuilt([entry("e7", "volcano")])).toContain("a volcano");
    expect(whatYouBuilt([entry("e8", "API"), entry("e9", "API")])).toContain("2 APIs");
    expect(whatYouBuilt([entry("e10", "New York"), entry("e11", "New York")])).toContain("2 New Yorks");
    expect(whatYouBuilt([entry("e12", "university")])).toContain("a university");
    expect(whatYouBuilt([entry("e13", "apple")])).toContain("an apple");
  });
});
