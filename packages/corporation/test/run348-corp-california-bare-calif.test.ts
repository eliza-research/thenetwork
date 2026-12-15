import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-bare-calif", () => {
  test("corp-california-bare-calif", () => {
    expect(isCaliforniaCity("Fresno, Calif")).toBe(true);
    expect(isCaliforniaCity("Fresno, Calif.")).toBe(true);
    expect(isCaliforniaCity("Austin, Texas")).toBe(false);
  });
  test("run350 follow-up", () => {
    expect(isCaliforniaCity("Fresno CA")).toBe(true);
    expect(isCaliforniaCity("Fresno CA 93701")).toBe(true);
    expect(isCaliforniaCity("Ca Mau")).toBe(false);
  });
});

