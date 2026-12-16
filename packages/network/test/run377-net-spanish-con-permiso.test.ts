import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("net-spanish-con-permiso", () => {
  test("net-spanish-con-permiso", () => {
    expect(isSpanishText("con permiso por favor")).toBe(true);
    expect(isSpanishText("con-permiso-por-favor")).toBe(true);
    expect(isSpanishText('he just said "con permiso" to me')).toBe(false);
    expect(isSpanishText("hola amigo")).toBe(true);
    expect(isSpanishText("hello there friend")).toBe(false);
  });
});
