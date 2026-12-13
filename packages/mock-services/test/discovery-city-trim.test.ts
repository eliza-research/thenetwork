import { describe, expect, test } from "vitest";
import { buildCityOpenDataRows } from "../src/services/discovery.ts";
describe("buildCityOpenDataRows city trimming", () => {
  test("padded city codes return that city, not the NYC fallback", () => {
    const now = Date.UTC(2026, 11, 13);
    expect(buildCityOpenDataRows(" sf ", 2, now)[0]?.business_id).toBe("SF-1000");
    expect(buildCityOpenDataRows(" NYC ", 2, now)[0]?.camis).toBe("NYC-1000");
  });
});
