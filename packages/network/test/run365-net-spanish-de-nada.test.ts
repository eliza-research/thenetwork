import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("net-spanish-de-nada", () => {
  test("net-spanish-de-nada", () => {
    expect(isSpanishText("de nada, con gusto")).toBe(true);
    expect(isSpanishText("hello there friend")).toBe(false);
    expect(isSpanishText("gracias")).toBe(true);
    expect(isSpanishText("muchas gracias")).toBe(true);
    expect(isSpanishText("denada")).toBe(true);
  });
});
