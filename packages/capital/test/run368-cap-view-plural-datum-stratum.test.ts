import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-datum-stratum", () => {
  test("cap-view-plural-datum-stratum", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "datum"), entry("e2", "datum")])).toContain("2 data");
    expect(whatYouBuilt([entry("e3", "stratum"), entry("e4", "stratum")])).toContain("2 strata");
  });
});
