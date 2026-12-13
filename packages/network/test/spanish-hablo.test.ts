import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("isSpanishText language statements", () => {
  test("speaking statements and soy menor read as Spanish", () => {
    expect(isSpanishText("no hablo inglés")).toBe(true);
    expect(isSpanishText("hablo español")).toBe(true);
    expect(isSpanishText("soy menor")).toBe(true);
    expect(isSpanishText("hola")).toBe(true);
    expect(isSpanishText("hello there")).toBe(false);
  });
});
