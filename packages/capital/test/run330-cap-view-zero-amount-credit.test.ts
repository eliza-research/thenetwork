import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-zero-amount-credit", () => {
  test("cap-view-zero-amount-credit", () => {
    const zero = { id: "v1", member: "m", t: 1, category: "vouch", sign: 1, amount: 0, base: 10, multiplier: 0, provenance: { eventId: "v1", eventType: "value_received", counterparts: [], confirmedBy: [], outcome: "x" } }; expect(whatYouBuilt([zero as never])).toContain("Nothing here yet");
    const real = { ...zero, amount: 10, multiplier: 1 }; expect(whatYouBuilt([real as never])).toContain("vouched for someone");
  });
});
