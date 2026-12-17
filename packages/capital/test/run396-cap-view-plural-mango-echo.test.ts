import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-mango-echo", () => {
  test("cap-view-plural-mango-echo", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "mango"), entry("e2", "mango")])).toContain("2 mangoes");
    expect(whatYouBuilt([entry("e3", "echo"), entry("e4", "echo")])).toContain("2 echoes");
    expect(whatYouBuilt([entry("e5", "Mango"), entry("e6", "Mango")])).toContain("2 Mangoes");
    expect(whatYouBuilt([entry("e7", "mango")])).toContain("a mango");
    expect(whatYouBuilt([entry("e8", "API"), entry("e9", "API")])).toContain("2 APIs");
    expect(whatYouBuilt([entry("e10", "New York"), entry("e11", "New York")])).toContain("2 New Yorks");
    expect(whatYouBuilt([entry("e12", "university")])).toContain("a university");
    expect(whatYouBuilt([entry("e13", "apple")])).toContain("an apple");
  });
});
