import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-mosquito-embargo", () => {
  test("cap-view-plural-mosquito-embargo", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "mosquito"), entry("e2", "mosquito")])).toContain("2 mosquitoes");
    expect(whatYouBuilt([entry("e3", "embargo"), entry("e4", "embargo")])).toContain("2 embargoes");
    expect(whatYouBuilt([entry("e5", "Mosquito"), entry("e6", "Mosquito")])).toContain("2 Mosquitoes");
    expect(whatYouBuilt([entry("e7", "mosquito")])).toContain("an embargo");
  });
});
