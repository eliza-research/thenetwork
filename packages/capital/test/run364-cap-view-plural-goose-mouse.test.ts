import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-goose-mouse", () => {
  test("cap-view-plural-goose-mouse", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "goose"), entry("e2", "goose")])).toContain("2 geese");
    expect(whatYouBuilt([entry("e3", "mouse"), entry("e4", "mouse")])).toContain("2 mice");
    expect(whatYouBuilt([entry("e5", "dinner"), entry("e6", "dinner")])).toContain("2 dinners");
  });
});
