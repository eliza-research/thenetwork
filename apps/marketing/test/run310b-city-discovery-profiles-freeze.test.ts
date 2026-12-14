import { describe, expect, test } from "vitest";
import { CITY_DISCOVERY_PROFILES } from "../src/discovery.ts";

describe("city discovery profiles", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(CITY_DISCOVERY_PROFILES)).toBe(true);
    expect(Object.isFrozen(CITY_DISCOVERY_PROFILES["nyc"])).toBe(true);
  });
});
