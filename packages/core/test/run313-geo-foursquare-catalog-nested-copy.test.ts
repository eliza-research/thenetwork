import { describe, expect, test } from "vitest";
import { foursquareOsSeedCatalog } from "../src/cities.ts";

describe("geo-foursquare-catalog-nested-copy", () => {
  test("geo-foursquare-catalog-nested-copy", () => {
    const a = foursquareOsSeedCatalog("sf"); a[0]!.personaPriors.default!.alpha = 0; a[0]!.cuisineTags?.push("x");
    const b = foursquareOsSeedCatalog("sf"); expect(b[0]!.personaPriors.default!.alpha).not.toBe(0); expect(b[0]!.cuisineTags).not.toContain("x");
  });
});
