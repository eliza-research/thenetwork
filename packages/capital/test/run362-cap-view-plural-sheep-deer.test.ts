import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-sheep-deer", () => {
  test("cap-view-plural-sheep-deer", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "sheep"), entry("e2", "sheep")])).toContain("2 sheep");
    expect(whatYouBuilt([entry("e3", "deer"), entry("e4", "deer")])).toContain("2 deer");
    expect(whatYouBuilt([entry("e5", "dinner"), entry("e6", "dinner")])).toContain("2 dinners");
  });
});
