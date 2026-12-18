import { describe, expect, test } from "vitest";
import { foursquareOsSeedCatalog } from "../src/cities.ts";

describe("foursquareOsSeedCatalog copies", () => {
  test("mutating a returned venue does not rewrite the seed catalog", () => {
    const first = foursquareOsSeedCatalog("nyc")[0]!;
    const hobbies = [...(first.hobbies ?? [])];
    const cuisineTags = [...(first.cuisineTags ?? [])];
    const creativeAlpha = first.personaPriors.creative!.alpha;
    const openMin = first.hours[0]!.openMin;

    first.hobbies!.push("mutated-hobby");
    first.cuisineTags!.push("mutated-cuisine");
    first.personaPriors.creative!.alpha = 999;
    first.hours[0]!.openMin = 0;

    const again = foursquareOsSeedCatalog("nyc")[0]!;
    expect(again.hobbies).toEqual(hobbies);
    expect(again.cuisineTags).toEqual(cuisineTags);
    expect(again.personaPriors.creative!.alpha).toBe(creativeAlpha);
    expect(again.hours[0]!.openMin).toBe(openMin);

    const fromAll = foursquareOsSeedCatalog().find(v => v.id === again.id)!;
    expect(fromAll.hobbies).toEqual(hobbies);
    expect(fromAll.personaPriors.creative!.alpha).toBe(creativeAlpha);
  });
});
