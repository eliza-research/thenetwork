import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-mosquito-buffalo", () => {
  test("cap-view-plural-mosquito-buffalo", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "mosquito"), entry("e2", "mosquito")])).toContain("2 mosquitoes");
    expect(whatYouBuilt([entry("e3", "buffalo"), entry("e4", "buffalo")])).toContain("2 buffaloes");
    expect(whatYouBuilt([entry("e5", "Mosquito"), entry("e6", "Mosquito")])).toContain("2 Mosquitoes");
    expect(whatYouBuilt([entry("e7", "mosquito")])).toContain("a mosquito");
    expect(whatYouBuilt([entry("e8", "API"), entry("e9", "API")])).toContain("2 APIs");
    expect(whatYouBuilt([entry("e10", "New York"), entry("e11", "New York")])).toContain("2 New Yorks");
    expect(whatYouBuilt([entry("e12", "university")])).toContain("a university");
    expect(whatYouBuilt([entry("e13", "apple")])).toContain("an apple");
  });
});
