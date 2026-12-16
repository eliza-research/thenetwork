import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-volcano-tornado", () => {
  test("cap-view-plural-volcano-tornado", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "volcano"), entry("e2", "volcano")])).toContain("2 volcanoes");
    expect(whatYouBuilt([entry("e3", "tornado"), entry("e4", "tornado")])).toContain("2 tornadoes");
    expect(whatYouBuilt([entry("e5", "Volcano"), entry("e6", "Volcano")])).toContain("2 Volcanoes");
    expect(whatYouBuilt([entry("e7", "volcano")])).toContain("a volcano");
  });
});
