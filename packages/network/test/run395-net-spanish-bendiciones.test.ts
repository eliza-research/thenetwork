import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("net-spanish-bendiciones", () => {
  test("net-spanish-bendiciones", () => {
    expect(isSpanishText("bendiciones para ti")).toBe(true);
    expect(isSpanishText("bendiciones-para-ti")).toBe(true);
    expect(isSpanishText('he just said "bendiciones" to me')).toBe(false);
    expect(isSpanishText("hola amigo")).toBe(true);
    expect(isSpanishText("hello there friend")).toBe(false);
  });
});
