import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-article-label", () => {
  test("cap-view-article-label", () => {
    const entry = (id: string, label: string) => ({ id, member: "m1", t: 0, category: "organizing", sign: 1, amount: 1, base: 1, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "x", label } }) as never;
    expect(whatYouBuilt([entry("e1", "a dinner")])).toContain("a dinner"); expect(whatYouBuilt([entry("e1", "a dinner")])).not.toContain("a a dinner");
    expect(whatYouBuilt([entry("e1", "a dinner"), entry("e2", "a dinner")])).toContain("2 dinners");
  });
});
