import { describe, expect, test } from "vitest";
import { NEIGHBORHOODS } from "../src/packs/friendship/geo.ts";

describe("friendship NEIGHBORHOODS freeze", () => {
  test("the neighborhood list and its entries are frozen", () => {
    expect(Object.isFrozen(NEIGHBORHOODS)).toBe(true);
    expect(Object.isFrozen(NEIGHBORHOODS[0])).toBe(true);
    expect(() => (NEIGHBORHOODS as unknown as unknown[]).push({})).toThrow();
    expect(() => (NEIGHBORHOODS[0] as { access: number }).access = 0).toThrow();
    expect(NEIGHBORHOODS[0]!.name).toBe("Financial District");
  });
});
