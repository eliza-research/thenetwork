import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("net-spanish-madrugada", () => {
  test("net-spanish-madrugada", () => {
    expect(isSpanishText("en la madrugada amigo")).toBe(true);
    expect(isSpanishText("en-la-madrugada-amigo")).toBe(true);
    expect(isSpanishText('he just said "madrugada" to me')).toBe(false);
    expect(isSpanishText("hola amigo")).toBe(true);
    expect(isSpanishText("hello there friend")).toBe(false);
  });
});
