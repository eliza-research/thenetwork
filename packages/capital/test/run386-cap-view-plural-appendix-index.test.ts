import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-appendix-index", () => {
  test("cap-view-plural-appendix-index", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "appendix"), entry("e2", "appendix")])).toContain("2 appendices");
    expect(whatYouBuilt([entry("e3", "index"), entry("e4", "index")])).toContain("2 indices");
    expect(whatYouBuilt([entry("e5", "Appendix"), entry("e6", "Appendix")])).toContain("2 Appendices");
    expect(whatYouBuilt([entry("e7", "appendix")])).toContain("an appendix");
    expect(whatYouBuilt([entry("e8", "API"), entry("e9", "API")])).toContain("2 APIs");
    expect(whatYouBuilt([entry("e10", "New York"), entry("e11", "New York")])).toContain("2 New Yorks");
    expect(whatYouBuilt([entry("e12", "university")])).toContain("a university");
    expect(whatYouBuilt([entry("e13", "apple")])).toContain("an apple");
  });
});
