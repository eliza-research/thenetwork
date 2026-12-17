import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-datum-medium", () => {
  test("cap-view-plural-datum-medium", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "datum"), entry("e2", "datum")])).toContain("2 data");
    expect(whatYouBuilt([entry("e3", "medium"), entry("e4", "medium")])).toContain("2 media");
    expect(whatYouBuilt([entry("e5", "Datum"), entry("e6", "Datum")])).toContain("2 Data");
    expect(whatYouBuilt([entry("e7", "datum")])).toContain("a datum");
    expect(whatYouBuilt([entry("e8", "API"), entry("e9", "API")])).toContain("2 APIs");
    expect(whatYouBuilt([entry("e10", "New York"), entry("e11", "New York")])).toContain("2 New Yorks");
    expect(whatYouBuilt([entry("e12", "university")])).toContain("a university");
    expect(whatYouBuilt([entry("e13", "apple")])).toContain("an apple");
  });
});
