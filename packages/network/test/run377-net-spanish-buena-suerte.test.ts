import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("net-spanish-buena-suerte", () => {
  test("net-spanish-buena-suerte", () => {
    expect(isSpanishText("buena suerte amigo")).toBe(true);
    expect(isSpanishText("buena-suerte-amigo")).toBe(true);
    expect(isSpanishText('he just said "buena suerte" to me')).toBe(false);
    expect(isSpanishText("hola amigo")).toBe(true);
    expect(isSpanishText("hello there friend")).toBe(false);
  });
});
