import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("net-spanish-muchas-gracias", () => {
  test("net-spanish-muchas-gracias", () => {
    expect(isSpanishText("muchas gracias amigo")).toBe(true);
    expect(isSpanishText("muchas-gracias-amigo")).toBe(true);
    expect(isSpanishText('he just said "muchas gracias" to me')).toBe(false);
    expect(isSpanishText("hola amigo")).toBe(true);
    expect(isSpanishText("hello there friend")).toBe(false);
  });
});
