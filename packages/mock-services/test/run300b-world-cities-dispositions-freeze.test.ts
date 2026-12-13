import { describe, expect, test } from "vitest";
import { ALL_WORLD_CITIES } from "../src/world/population.ts";
import { ALL_EXTERNAL_DISPOSITIONS } from "../src/world/types.ts";

describe("world city/disposition freeze", () => {
  test("both lists are frozen", () => {
    expect(Object.isFrozen(ALL_WORLD_CITIES)).toBe(true);
    expect(Object.isFrozen(ALL_EXTERNAL_DISPOSITIONS)).toBe(true);
    expect(() => (ALL_WORLD_CITIES as string[]).push("austin")).toThrow();
    expect(() => (ALL_EXTERNAL_DISPOSITIONS as unknown as string[]).push("enthusiastic_converter")).toThrow();
    expect(ALL_WORLD_CITIES[0]).toBe("nyc");
    expect(ALL_EXTERNAL_DISPOSITIONS).toContain("minor_red_line");
  });
});
