import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-fungus-nucleus", () => {
  test("cap-view-plural-fungus-nucleus", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "fungus"), entry("e2", "fungus")])).toContain("2 fungi");
    expect(whatYouBuilt([entry("e3", "nucleus"), entry("e4", "nucleus")])).toContain("2 nuclei");
  });
});
