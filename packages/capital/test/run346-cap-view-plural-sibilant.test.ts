import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-sibilant", () => {
  test("cap-view-plural-sibilant", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("1", "church"), entry("2", "church")])).toContain("2 churches");
    expect(whatYouBuilt([entry("1", "box"), entry("2", "box")])).toContain("2 boxes");
    expect(whatYouBuilt([entry("1", "dinner"), entry("2", "dinner")])).toContain("2 dinners");
    expect(whatYouBuilt([entry("1", "dinners"), entry("2", "dinners")])).toContain("2 dinners");
  });
});
