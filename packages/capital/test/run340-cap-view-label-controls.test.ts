import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-label-controls", () => {
  test("cap-view-label-controls", () => {
    const entry = { id: "1", member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: "e1", eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label: "climbing\n\u0007night" } };
    expect(whatYouBuilt([entry] as never)).toContain("climbing night");
    expect(whatYouBuilt([entry] as never)).not.toContain("\u0007");
  });
});
