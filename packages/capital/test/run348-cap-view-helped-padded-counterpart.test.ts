import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-helped-padded-counterpart", () => {
  test("cap-view-helped-padded-counterpart", () => {
    const entry = (id: string, cp: string) => ({ id, member: "a", t: 1, category: "help", sign: 1, amount: 3, base: 3, multiplier: 1, provenance: { eventId: id, eventType: "help_confirmed", counterparts: [cp], confirmedBy: [cp], outcome: "help" } }) as never;
    expect(whatYouBuilt([entry("e1", "b"), entry("e2", " b ")])).toContain("helped a member");
    expect(whatYouBuilt([entry("e1", "b"), entry("e2", "c")])).toContain("helped 2 members");
  });
});
