import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-halo-cargo", () => {
  test("cap-view-plural-halo-cargo", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "halo"), entry("e2", "halo")])).toContain("2 haloes");
    expect(whatYouBuilt([entry("e3", "cargo"), entry("e4", "cargo")])).toContain("2 cargoes");
    expect(whatYouBuilt([entry("e5", "Halo"), entry("e6", "Halo")])).toContain("2 Haloes");
    expect(whatYouBuilt([entry("e7", "halo")])).toContain("a halo");
    expect(whatYouBuilt([entry("e8", "API"), entry("e9", "API")])).toContain("2 APIs");
    expect(whatYouBuilt([entry("e10", "New York"), entry("e11", "New York")])).toContain("2 New Yorks");
    expect(whatYouBuilt([entry("e12", "university")])).toContain("a university");
    expect(whatYouBuilt([entry("e13", "apple")])).toContain("an apple");
  });
});
