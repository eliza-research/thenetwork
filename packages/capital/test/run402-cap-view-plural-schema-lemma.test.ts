import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-schema-lemma", () => {
  test("cap-view-plural-schema-lemma", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "schema"), entry("e2", "schema")])).toContain("2 schemata");
    expect(whatYouBuilt([entry("e3", "lemma"), entry("e4", "lemma")])).toContain("2 lemmata");
    expect(whatYouBuilt([entry("e5", "Schema"), entry("e6", "Schema")])).toContain("2 Schemata");
    expect(whatYouBuilt([entry("e7", "schema")])).toContain("a schema");
    expect(whatYouBuilt([entry("e8", "API"), entry("e9", "API")])).toContain("2 APIs");
    expect(whatYouBuilt([entry("e10", "New York"), entry("e11", "New York")])).toContain("2 New Yorks");
    expect(whatYouBuilt([entry("e12", "university")])).toContain("a university");
    expect(whatYouBuilt([entry("e13", "apple")])).toContain("an apple");
  });
});
