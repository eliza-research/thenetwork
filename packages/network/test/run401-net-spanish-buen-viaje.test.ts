import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("net-spanish-buen-viaje", () => {
  test("net-spanish-buen-viaje", () => {
    expect(isSpanishText("buen viaje amigo")).toBe(true);
    expect(isSpanishText("buen-viaje-amigo")).toBe(true);
    expect(isSpanishText('he just said "buen viaje" to me')).toBe(false);
    expect(isSpanishText("hola amigo")).toBe(true);
    expect(isSpanishText("hello there friend")).toBe(false);
  });
});
