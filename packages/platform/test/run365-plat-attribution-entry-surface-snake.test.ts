import { describe, expect, test } from "vitest";
import { homeCityOf, isVoipLineType, parseAttribution, parseHome } from "../src/accounts.ts";

describe("plat-attribution-entry-surface-snake", () => {
  test("plat-attribution-entry-surface-snake", () => {
    expect(parseAttribution({ entry_surface: "spring" })).toEqual({ entrySurface: "spring" });
    expect(parseAttribution({ entrySurface: "spring" })).toEqual({ entrySurface: "spring" });
  });
});
