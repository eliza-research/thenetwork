import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("net-spanish-buen-provecho", () => {
  test("net-spanish-buen-provecho", () => {
    expect(isSpanishText("buen provecho amigo")).toBe(true);
    expect(isSpanishText("buen-provecho-amigo")).toBe(true);
    expect(isSpanishText('he just said "buen provecho" to me')).toBe(false);
    expect(isSpanishText("hola amigo")).toBe(true);
    expect(isSpanishText("hello there friend")).toBe(false);
  });
});
