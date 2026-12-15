import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("net-spanish-buenas", () => {
  test("net-spanish-buenas", () => {
    expect(isSpanishText("buenas")).toBe(true);
    expect(isSpanishText("hello there")).toBe(false);
  });
});
