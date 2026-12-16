import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("net-spanish-de-acuerdo", () => {
  test("net-spanish-de-acuerdo", () => {
    expect(isSpanishText("de acuerdo contigo")).toBe(true);
    expect(isSpanishText('he just said "de acuerdo" to me')).toBe(false);
    expect(isSpanishText("hola amigo")).toBe(true);
    expect(isSpanishText("hello there friend")).toBe(false);
  });
});
