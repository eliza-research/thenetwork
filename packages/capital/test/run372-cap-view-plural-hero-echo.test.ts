import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-hero-echo", () => {
  test("cap-view-plural-hero-echo", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "hero"), entry("e2", "hero")])).toContain("2 heroes");
    expect(whatYouBuilt([entry("e3", "echo"), entry("e4", "echo")])).toContain("2 echoes");
    expect(whatYouBuilt([entry("e5", "Hero"), entry("e6", "Hero")])).toContain("2 Heroes");
    expect(whatYouBuilt([entry("e7", "hero")])).toContain("an echo");
  });
});
