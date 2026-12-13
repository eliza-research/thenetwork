import { describe, expect, test } from "vitest";
import { ALCOHOL_CENTRIC_CATEGORIES } from "../src/cities.ts";
import { isVenueAlcoholCentric } from "../src/venues.ts";

describe("alcohol-centric categories are immutable", () => {
  test("deleting a category through the export does not change the alcohol check", () => {
    expect(() => (ALCOHOL_CENTRIC_CATEGORIES as Set<string>).delete("brewery")).toThrow();
    expect(ALCOHOL_CENTRIC_CATEGORIES.has("brewery")).toBe(true);
    expect(isVenueAlcoholCentric({ category: "brewery", isBarOnly: false } as never)).toBe(true);
  });
});
