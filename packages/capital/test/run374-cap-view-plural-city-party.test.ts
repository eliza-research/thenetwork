import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-city-party", () => {
  test("cap-view-plural-city-party", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "city"), entry("e2", "city")])).toContain("2 cities");
    expect(whatYouBuilt([entry("e3", "party"), entry("e4", "party")])).toContain("2 parties");
    expect(whatYouBuilt([entry("e5", "City"), entry("e6", "City")])).toContain("2 Cities");
    expect(whatYouBuilt([entry("e7", "city")])).toContain("a city");
  });
});
