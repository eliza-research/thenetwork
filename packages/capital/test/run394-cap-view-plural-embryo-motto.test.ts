import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-embryo-motto", () => {
  test("cap-view-plural-embryo-motto", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "embryo"), entry("e2", "embryo")])).toContain("2 embryoes");
    expect(whatYouBuilt([entry("e3", "motto"), entry("e4", "motto")])).toContain("2 mottoes");
    expect(whatYouBuilt([entry("e5", "Embryo"), entry("e6", "Embryo")])).toContain("2 Embryoes");
    expect(whatYouBuilt([entry("e7", "embryo")])).toContain("an embryo");
    expect(whatYouBuilt([entry("e8", "API"), entry("e9", "API")])).toContain("2 APIs");
    expect(whatYouBuilt([entry("e10", "New York"), entry("e11", "New York")])).toContain("2 New Yorks");
    expect(whatYouBuilt([entry("e12", "university")])).toContain("a university");
    expect(whatYouBuilt([entry("e13", "apple")])).toContain("an apple");
  });
});
