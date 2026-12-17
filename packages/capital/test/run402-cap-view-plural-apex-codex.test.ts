import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-apex-codex", () => {
  test("cap-view-plural-apex-codex", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "apex"), entry("e2", "apex")])).toContain("2 apices");
    expect(whatYouBuilt([entry("e3", "codex"), entry("e4", "codex")])).toContain("2 codices");
    expect(whatYouBuilt([entry("e5", "Apex"), entry("e6", "Apex")])).toContain("2 Apices");
    expect(whatYouBuilt([entry("e7", "apex")])).toContain("an apex");
    expect(whatYouBuilt([entry("e8", "API"), entry("e9", "API")])).toContain("2 APIs");
    expect(whatYouBuilt([entry("e10", "New York"), entry("e11", "New York")])).toContain("2 New Yorks");
    expect(whatYouBuilt([entry("e12", "university")])).toContain("a university");
    expect(whatYouBuilt([entry("e13", "apple")])).toContain("an apple");
  });
});
