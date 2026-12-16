import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-vouch-duplicate-counterpart", () => {
  test("cap-view-vouch-duplicate-counterpart", () => {
    const vouch = (id: string) => ({ id, member: "a", t: 1, category: "vouch", sign: 1, amount: 10, base: 10, multiplier: 1, provenance: { eventId: id, eventType: "value_received", counterparts: ["b"], confirmedBy: [], outcome: "vouched" } }) as never;
    expect(whatYouBuilt([vouch("e1"), vouch("e2")])).toContain("vouched for someone");
    expect(whatYouBuilt([vouch("e1"), vouch("e2")])).not.toContain("2 people");
  });
});
