import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-wife-life", () => {
  test("cap-view-plural-wife-life", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "wife"), entry("e2", "wife")])).toContain("2 wives");
    expect(whatYouBuilt([entry("e3", "life"), entry("e4", "life")])).toContain("2 lives");
    expect(whatYouBuilt([entry("e5", "Wife"), entry("e6", "Wife")])).toContain("2 Wives");
    expect(whatYouBuilt([entry("e7", "wife")])).toContain("a wife");
    expect(whatYouBuilt([entry("e8", "API"), entry("e9", "API")])).toContain("2 APIs");
    expect(whatYouBuilt([entry("e10", "New York"), entry("e11", "New York")])).toContain("2 New Yorks");
    expect(whatYouBuilt([entry("e12", "university")])).toContain("a university");
    expect(whatYouBuilt([entry("e13", "apple")])).toContain("an apple");
  });
});
