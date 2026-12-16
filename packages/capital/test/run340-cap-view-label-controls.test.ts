import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-label-controls", () => {
  test("cap-view-label-controls", () => {
    const entry = { id: "1", member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: "e1", eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label: "climbing\n\u0007night" } };
    expect(whatYouBuilt([entry] as never)).toContain("climbing night");
    expect(whatYouBuilt([entry] as never)).not.toContain("\u0007");
    const c1 = { ...entry, provenance: { ...entry.provenance, label: "climbing\u0085night\u009b" } };
    expect(whatYouBuilt([c1] as never)).toContain("climbing night");
    expect(whatYouBuilt([c1] as never)).not.toContain("\u0085");
    expect(whatYouBuilt([c1] as never)).not.toContain("\u009b");
  });
});
