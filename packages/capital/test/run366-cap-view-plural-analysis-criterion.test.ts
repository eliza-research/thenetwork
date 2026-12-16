import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-analysis-criterion", () => {
  test("cap-view-plural-analysis-criterion", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "analysis"), entry("e2", "analysis")])).toContain("2 analyses");
    expect(whatYouBuilt([entry("e3", "criterion"), entry("e4", "criterion")])).toContain("2 criteria");
  });
});
