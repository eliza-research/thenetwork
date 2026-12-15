import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-tomato-potato", () => {
  test("cap-view-plural-tomato-potato", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "tomato"), entry("e2", "tomato")])).toContain("2 tomatoes");
    expect(whatYouBuilt([entry("e3", "potato"), entry("e4", "potato")])).toContain("2 potatoes");
    expect(whatYouBuilt([entry("e5", "photo"), entry("e6", "photo")])).toContain("2 photos");
  });
});
