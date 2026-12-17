import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-stigma-dogma", () => {
  test("cap-view-plural-stigma-dogma", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "stigma"), entry("e2", "stigma")])).toContain("2 stigmata");
    expect(whatYouBuilt([entry("e3", "dogma"), entry("e4", "dogma")])).toContain("2 dogmata");
    expect(whatYouBuilt([entry("e5", "Stigma"), entry("e6", "Stigma")])).toContain("2 Stigmata");
    expect(whatYouBuilt([entry("e7", "stigma")])).toContain("a stigma");
    expect(whatYouBuilt([entry("e8", "API"), entry("e9", "API")])).toContain("2 APIs");
    expect(whatYouBuilt([entry("e10", "New York"), entry("e11", "New York")])).toContain("2 New Yorks");
    expect(whatYouBuilt([entry("e12", "university")])).toContain("a university");
    expect(whatYouBuilt([entry("e13", "apple")])).toContain("an apple");
    expect(whatYouBuilt([entry("e14", "uninvited guest")])).toContain("an uninvited guest"); expect(whatYouBuilt([entry("e15", "onerous task")])).toContain("an onerous task"); expect(whatYouBuilt([entry("e16", "user")])).toContain("a user"); expect(whatYouBuilt([entry("e17", "european")])).toContain("a european"); expect(whatYouBuilt([entry("e18", "one")])).toContain("a one");
  });
});
