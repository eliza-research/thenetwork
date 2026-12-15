import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-calif-abbrev", () => {
  test("corp-california-calif-abbrev", () => {
    expect(isCaliforniaCity("Fresno, Calif.")).toBe(true);
    expect(isCaliforniaCity("San Diego CA 92101")).toBe(true);
    expect(isCaliforniaCity("Austin, TX 73301")).toBe(false);
    expect(isCaliforniaCity("Los Angeles")).toBe(true);
  });
});
