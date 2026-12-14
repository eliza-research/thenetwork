import { describe, expect, test } from "vitest";
import { resolveCity } from "../src/cities.ts";

describe("geo-resolve-city-abbrev", () => {
  test("geo-resolve-city-abbrev", () => {
    expect(resolveCity("I live in SF now")).toBe("sf");
    expect(resolveCity("flying to LA tomorrow")).toBe("la");
    expect(resolveCity("San Francisco")).toBe("sf");
  });
});
