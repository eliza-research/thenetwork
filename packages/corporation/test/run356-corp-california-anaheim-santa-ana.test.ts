import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-anaheim-santa-ana", () => {
  test("corp-california-anaheim-santa-ana", () => {
    expect(isCaliforniaCity("Anaheim")).toBe(true);
    expect(isCaliforniaCity("Santa Ana")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
