import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-index-vertex", () => {
  test("cap-view-plural-index-vertex", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "index"), entry("e2", "index")])).toContain("2 indices");
    expect(whatYouBuilt([entry("e3", "vertex"), entry("e4", "vertex")])).toContain("2 vertices");
  });
});
