import { describe, expect, test } from "vitest";
import { hood, NEIGHBORHOOD, NEIGHBORHOOD_BY_NAME } from "../src/packs/friendship/geo.ts";

describe("neighborhood lookup maps are immutable", () => {
  test("entries cannot be added, replaced or removed through the exports", () => {
    const first = NEIGHBORHOOD.values().next().value!;
    expect(() => (NEIGHBORHOOD as Map<string, unknown>).delete(first.id)).toThrow();
    expect(() => (NEIGHBORHOOD_BY_NAME as Map<string, unknown>).set("nowhere", first)).toThrow();
    expect(hood(first.id)).toBe(first);
    expect(hood(first.name)).toBe(first);
  });
});
