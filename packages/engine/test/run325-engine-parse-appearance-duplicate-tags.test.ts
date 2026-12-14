import { describe, expect, test } from "vitest";
import { parseAppearance } from "../src/packs/dating/appearance.ts";

describe("engine-parse-appearance-duplicate-tags", () => {
  test("engine-parse-appearance-duplicate-tags", () => {
    expect(parseAppearance(["appearance:face=1.00", "appearance:face=-2.00", "appearance:body=0", "appearance:overall=0", "appearance:conf=0.90"])).toBeUndefined();
    expect(parseAppearance(["appearance:face=1.00", "appearance:face=1.00", "appearance:body=0", "appearance:overall=0", "appearance:conf=0.90"])?.face).toBe(1);
  });
});
