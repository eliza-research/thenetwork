import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("net-spanish-lo-siento", () => {
  test("net-spanish-lo-siento", () => {
    expect(isSpanishText("lo siento mucho")).toBe(true);
    expect(isSpanishText("hello there friend")).toBe(false);
  });
});
