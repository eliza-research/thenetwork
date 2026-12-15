import { describe, expect, test } from "vitest";
import { getCity, listCities } from "../src/cities.ts";

describe("core-cities-list-copy", () => {
  test("core-cities-list-copy", () => {
    const listed = listCities(); const first = listed[0]!; const name = first.name; (first as { name: string }).name = "Mutated"; expect(getCity(first.id)!.name).toBe(name); const one = getCity("nyc")!; (one as { name: string }).name = "Mutated"; expect(getCity("nyc")!.name).not.toBe("Mutated");
    expect(getCity("nope")).toBeUndefined(); expect(listCities().length).toBeGreaterThan(0);
  });
});
