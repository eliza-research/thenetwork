import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("isSpanishText common greetings", () => {
  test("gracias and buenas read as Spanish", () => {
    expect(isSpanishText("gracias")).toBe(true);
    expect(isSpanishText("buenas, busco amigos")).toBe(true);
  });

  test("English controls stay English", () => {
    expect(isSpanishText("thanks, looking for friends")).toBe(false);
    expect(isSpanishText("grace period")).toBe(false);
  });
});
