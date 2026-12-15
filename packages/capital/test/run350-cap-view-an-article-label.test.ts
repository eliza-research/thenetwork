import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-an-article-label", () => {
  test("cap-view-an-article-label", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "apple picking")])).toContain("an apple picking");
    expect(whatYouBuilt([entry("e2", "dinner")])).toContain("a dinner");
    expect(whatYouBuilt([entry("e3", "university cleanup")])).toContain("a university cleanup");
    expect(whatYouBuilt([entry("e4", "hour of help")])).toContain("an hour of help");
    expect(whatYouBuilt([entry("e5", "european tour")])).toContain("a european tour");
  });
});
