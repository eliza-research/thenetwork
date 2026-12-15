import { describe, expect, test } from "vitest";
import { locationOk } from "../src/packs/business/rules.ts";

describe("eng-location-area-spelling", () => {
  test("eng-location-area-spelling", () => {
    const cand = { modes: new Set(["onsite"]), market: "nyc", areas: new Set([" Williamsburg "]) } as never;
    expect(locationOk(cand, { mode: "onsite", market: "nyc", area: "williamsburg" } as never)).toBe(true);
    expect(locationOk(cand, { mode: "onsite", market: "nyc", area: "  " } as never)).toBe(false);
    expect(locationOk(cand, { mode: "onsite", market: "nyc", area: "astoria" } as never)).toBe(false);
    const cand2 = { modes: new Set(["onsite"]), market: "nyc", areas: new Set(["new york"]) } as never; expect(locationOk(cand2, { mode: "onsite", market: "nyc", area: "new  york" } as never)).toBe(true);
  });
});
