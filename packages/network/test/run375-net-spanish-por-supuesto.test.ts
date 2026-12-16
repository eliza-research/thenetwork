import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("net-spanish-por-supuesto", () => {
  test("net-spanish-por-supuesto", () => {
    expect(isSpanishText("por supuesto que si")).toBe(true);
    expect(isSpanishText('he just said "por supuesto" to me')).toBe(false);
    expect(isSpanishText("hola amigo")).toBe(true);
    expect(isSpanishText("hello there friend")).toBe(false);
  });
});
