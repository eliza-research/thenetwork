import { describe, expect, test } from "vitest";
import { hood, transitMinutes } from "../src/packs/friendship/geo.ts";

describe("engine-transit-minutes-invalid-access", () => {
  test("engine-transit-minutes-invalid-access", () => {
    const astoria = hood("astoria")!; expect(transitMinutes(astoria, { ...astoria, access: NaN })).toBe(Infinity); expect(transitMinutes(astoria, { ...hood("flushing")!, lat: NaN })).toBe(Infinity);
    expect(Number.isFinite(transitMinutes(astoria, hood("flushing")!))).toBe(true); expect(transitMinutes(astoria, astoria)).toBeLessThanOrEqual(12);
  });
});
