import { describe, expect, test } from "vitest";
import { getCityIds, registerCity } from "../src/cities.ts";

describe("geo-register-city-empty-id", () => {
  test("geo-register-city-empty-id", () => {
    expect(() => registerCity({ id: "  " } as never)).toThrow(/city id/);
    expect(getCityIds()).not.toContain("");
  });
});
