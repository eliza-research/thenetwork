import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("net-spanish-bienvenido", () => {
  test("net-spanish-bienvenido", () => {
    expect(isSpanishText("bienvenida a la ciudad")).toBe(true);
    expect(isSpanishText("hello there friend")).toBe(false);
  });
});
