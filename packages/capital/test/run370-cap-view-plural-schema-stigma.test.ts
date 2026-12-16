import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-schema-stigma", () => {
  test("cap-view-plural-schema-stigma", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "schema"), entry("e2", "schema")])).toContain("2 schemata");
    expect(whatYouBuilt([entry("e3", "stigma"), entry("e4", "stigma")])).toContain("2 stigmata");
  });
});
