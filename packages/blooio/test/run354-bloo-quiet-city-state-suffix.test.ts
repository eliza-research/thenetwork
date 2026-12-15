import { describe, expect, test } from "vitest";
import { resolveTimeZone } from "../src/quiet-hours.ts";

describe("bloo-quiet-city-state-suffix", () => {
  test("bloo-quiet-city-state-suffix", () => {
    expect(resolveTimeZone(undefined, "Chicago, IL")).toBe("America/Chicago");
    expect(resolveTimeZone(undefined, "Miami, Florida")).toBe("America/New_York");
    expect(resolveTimeZone(undefined, "Nowhere, ZZ")).toBeNull();
  });
});
