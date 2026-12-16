import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("net-spanish-enhorabuena", () => {
  test("net-spanish-enhorabuena", () => {
    expect(isSpanishText("enhorabuena amigo")).toBe(true);
    expect(isSpanishText("enhorabuena-amigo")).toBe(true);
    expect(isSpanishText('he just said "enhorabuena" to me')).toBe(false);
    expect(isSpanishText("hola amigo")).toBe(true);
    expect(isSpanishText("hello there friend")).toBe(false);
    expect(isSpanishText("I don't know, enhorabuena amigo, isn't it great")).toBe(true);
    expect(isSpanishText("he just said 'enhorabuena' to me")).toBe(false);
    expect(isSpanishText("she wrote 'don't say enhorabuena' here")).toBe(false);
  });
});
