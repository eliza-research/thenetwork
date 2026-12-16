import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-ox-louse", () => {
  test("cap-view-plural-ox-louse", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "ox"), entry("e2", "ox")])).toContain("2 oxen");
    expect(whatYouBuilt([entry("e3", "louse"), entry("e4", "louse")])).toContain("2 lice");
  });
});
