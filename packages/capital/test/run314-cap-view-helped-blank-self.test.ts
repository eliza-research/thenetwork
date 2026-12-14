import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-helped-blank-self", () => {
  test("cap-view-helped-blank-self", () => {
    const e = { id: "e1", member: "m1", t: 0, category: "help", sign: 1, amount: 1, base: 1, multiplier: 1, provenance: { eventId: "e1", eventType: "help_given", counterparts: ["m1", "", "  ", "m2"], confirmedBy: ["m2"], outcome: "helped" } } as never;
    expect(whatYouBuilt([e])).toContain("helped a member");
    expect(whatYouBuilt([e])).not.toContain("helped 4 members");
  });
});
