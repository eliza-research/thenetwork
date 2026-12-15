import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-needs-duplicate-event", () => {
  test("cap-view-needs-duplicate-event", () => {
    const entry = (id: string, eventId: string) => ({ id, member: "a", t: 1, category: "needs_answered", sign: 1, amount: 3, base: 3, multiplier: 1, provenance: { eventId, eventType: "need_answered", counterparts: ["b"], confirmedBy: ["b"], outcome: "answered" } }) as never;
    expect(whatYouBuilt([entry("e1", "n1"), entry("e2", "n1")])).toContain("one of the Network");
    expect(whatYouBuilt([entry("e1", "n1"), entry("e2", "n2")])).toContain("2 of the Network");
  });
});
