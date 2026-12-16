import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-phenomenon-thesis", () => {
  test("cap-view-plural-phenomenon-thesis", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "phenomenon"), entry("e2", "phenomenon")])).toContain("2 phenomena");
    expect(whatYouBuilt([entry("e3", "thesis"), entry("e4", "thesis")])).toContain("2 theses");
    expect(whatYouBuilt([entry("e5", "Phenomenon"), entry("e6", "Phenomenon")])).toContain("2 Phenomena");
    expect(whatYouBuilt([entry("e7", "phenomenon")])).toContain("a phenomenon");
  });
});
