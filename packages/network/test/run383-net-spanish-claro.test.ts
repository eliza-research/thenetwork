import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("net-spanish-claro", () => {
  test("net-spanish-claro", () => {
    expect(isSpanishText("claro que si amigo")).toBe(true);
    expect(isSpanishText("claro-que-si-amigo")).toBe(true);
    expect(isSpanishText('he just said "claro que si" to me')).toBe(false);
    expect(isSpanishText("hola amigo")).toBe(true);
    expect(isSpanishText("hello there friend")).toBe(false);
    expect(isSpanishText("I don't think claro que si works, it's odd")).toBe(true);
    expect(isSpanishText("he just said 'claro que si' to me")).toBe(false);
  });
});
