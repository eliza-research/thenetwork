import { describe, expect, it } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("Spanish age phrases", () => {
  it("reads mi edad and menor de edad as Spanish", () => {
    expect(isSpanishText("mi edad es 12")).toBe(true);
    expect(isSpanishText("soy menor de edad")).toBe(true);
    expect(isSpanishText("tengo 11 años")).toBe(true);
  });

  it("reads the accented nací as Spanish, like the unaccented naci", () => {
    expect(isSpanishText("nací en 2012")).toBe(true);
    expect(isSpanishText("naci en 2012")).toBe(true);
    expect(isSpanishText("nacimiento")).toBe(false);
  });

  it("does not read an English age statement as Spanish", () => {
    expect(isSpanishText("my age is 12")).toBe(false);
    expect(isSpanishText("I am 12 years old")).toBe(false);
  });
});
