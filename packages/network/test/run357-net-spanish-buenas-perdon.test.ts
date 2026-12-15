import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("net-spanish-buenas-perdon", () => {
  test("net-spanish-buenas-perdon", () => {
    expect(isSpanishText("buenas")).toBe(true);
    expect(isSpanishText("perdón, no hablo inglés")).toBe(true);
    expect(isSpanishText("busco amigos")).toBe(true);
    expect(isSpanishText("hello there")).toBe(false);
  });
});
