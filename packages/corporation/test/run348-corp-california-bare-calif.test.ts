import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-bare-calif", () => {
  test("corp-california-bare-calif", () => {
    expect(isCaliforniaCity("Fresno, Calif")).toBe(true);
    expect(isCaliforniaCity("Fresno, Calif.")).toBe(true);
    expect(isCaliforniaCity("Austin, Texas")).toBe(false);
  });
});
