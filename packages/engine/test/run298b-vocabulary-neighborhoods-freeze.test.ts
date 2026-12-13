import { describe, expect, test } from "vitest";
import { NEIGHBORHOODS } from "../src/packs/network/vocabulary.ts";

describe("NEIGHBORHOODS freeze", () => {
  test("the record and city lists are frozen", () => {
    expect(Object.isFrozen(NEIGHBORHOODS)).toBe(true);
    expect(Object.values(NEIGHBORHOODS).every((list) => Object.isFrozen(list))).toBe(true);
    expect(() => NEIGHBORHOODS.sf.push("Nowhere")).toThrow();
    expect(NEIGHBORHOODS.sf).toContain("Mission");
  });
});
