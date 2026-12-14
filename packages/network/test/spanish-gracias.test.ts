import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("isSpanishText gracias", () => {
  test("gracias reads as Spanish like hola and por favor", () => {
    expect(isSpanishText("hola")).toBe(true);
    expect(isSpanishText("gracias")).toBe(true);
    expect(isSpanishText("muchas gracias")).toBe(true);
    expect(isSpanishText("gracias por todo")).toBe(true);
  });

  test("English thanks and lookalike words are not Spanish", () => {
    expect(isSpanishText("thank you very much")).toBe(false);
    expect(isSpanishText("gracious host")).toBe(false);
  });
});
