import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("isSpanishText decomposed accents", () => {
  test("a decomposed tilde or acute accent reads as the same Spanish", () => {
    expect(isSpanishText("tengo 20 an\u0303os")).toBe(true);
    expect(isSpanishText("buenos di\u0301as")).toBe(true);
    expect(isSpanishText("mi cumplean\u0303os es hoy")).toBe(true);
  });

  test("composed Spanish and plain English keep their reading", () => {
    expect(isSpanishText("tengo 20 años")).toBe(true);
    expect(isSpanishText("hola, quiero hacer amigos")).toBe(true);
    expect(isSpanishText("hello, I want to make friends")).toBe(false);
  });
});
