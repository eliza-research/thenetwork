import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-vertebra-nebula", () => {
  test("cap-view-plural-vertebra-nebula", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "vertebra"), entry("e2", "vertebra")])).toContain("2 vertebrae");
    expect(whatYouBuilt([entry("e3", "nebula"), entry("e4", "nebula")])).toContain("2 nebulae");
    expect(whatYouBuilt([entry("e5", "Vertebra"), entry("e6", "Vertebra")])).toContain("2 Vertebrae");
    expect(whatYouBuilt([entry("e7", "vertebra")])).toContain("a vertebra");
    expect(whatYouBuilt([entry("e8", "API"), entry("e9", "API")])).toContain("2 APIs");
    expect(whatYouBuilt([entry("e10", "New York"), entry("e11", "New York")])).toContain("2 New Yorks");
    expect(whatYouBuilt([entry("e12", "university")])).toContain("a university");
    expect(whatYouBuilt([entry("e13", "apple")])).toContain("an apple");
  });
});
