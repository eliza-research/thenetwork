import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-sexual-orientation-gender-identity", () => {
  test("mcp-leaks-sexual-orientation-gender-identity", () => {
    expect(outputLeaks("a note about sexual orientation here")).not.toEqual([]);
    expect(outputLeaks("a note about gender identity here")).not.toEqual([]);
    expect(outputLeaks("a note about sexual-orientation here")).not.toEqual([]);
    expect(outputLeaks("a note about sexual_orientation here")).not.toEqual([]);
    expect(outputLeaks("a friendly note about dinner")).toEqual([]);
    expect(outputLeaks("a note about gender-identity here")).not.toEqual([]);
    expect(outputLeaks("a note about gender_identity here")).not.toEqual([]);
    expect(outputLeaks("a note about sexual orientations here")).not.toEqual([]);
    expect(outputLeaks("a note about gender identities here")).not.toEqual([]);
  });
});
