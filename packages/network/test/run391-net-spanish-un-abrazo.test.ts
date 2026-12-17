import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("net-spanish-un-abrazo", () => {
  test("net-spanish-un-abrazo", () => {
    expect(isSpanishText("un abrazo fuerte")).toBe(true);
    expect(isSpanishText("un-abrazo-fuerte")).toBe(true);
    expect(isSpanishText('he just said "un abrazo" to me')).toBe(false);
    expect(isSpanishText("hola amigo")).toBe(true);
    expect(isSpanishText("hello there friend")).toBe(false);
  });
});
