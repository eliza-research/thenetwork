import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-torpedo-domino", () => {
  test("cap-view-plural-torpedo-domino", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "torpedo"), entry("e2", "torpedo")])).toContain("2 torpedoes");
    expect(whatYouBuilt([entry("e3", "domino"), entry("e4", "domino")])).toContain("2 dominoes");
    expect(whatYouBuilt([entry("e5", "Torpedo"), entry("e6", "Torpedo")])).toContain("2 Torpedoes");
    expect(whatYouBuilt([entry("e7", "torpedo")])).toContain("a torpedo");
  });
});
