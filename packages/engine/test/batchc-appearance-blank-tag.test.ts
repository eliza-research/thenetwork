import { describe, expect, it } from "vitest";
import { parseAppearance } from "../src/packs/dating/appearance.ts";

describe("parseAppearance blank tag values", () => {
  it("does not read a blank value as a zero rating", () => {
    expect(parseAppearance(["appearance:face=", "appearance:body=0.5", "appearance:overall=0.5", "appearance:conf=0.9"])).toBeUndefined();
    expect(parseAppearance(["appearance:face= ", "appearance:body=0.5", "appearance:overall=0.5", "appearance:conf=0.9"])).toBeUndefined();
    expect(parseAppearance(["appearance:face", "appearance:body=0.5", "appearance:overall=0.5", "appearance:conf=0.9"])).toBeUndefined();
  });
  it("still parses a complete rating, including a real zero", () => {
    const parsed = parseAppearance(["appearance:face=0", "appearance:body=0.5", "appearance:overall=0.5", "appearance:conf=0.9"]);
    expect(parsed?.face).toBe(0);
    expect(parsed?.confidence).toBe(0.9);
  });
});
