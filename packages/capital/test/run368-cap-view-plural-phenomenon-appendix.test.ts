import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-phenomenon-appendix", () => {
  test("cap-view-plural-phenomenon-appendix", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "phenomenon"), entry("e2", "phenomenon")])).toContain("2 phenomena");
    expect(whatYouBuilt([entry("e3", "appendix"), entry("e4", "appendix")])).toContain("2 appendices");
  });
});
