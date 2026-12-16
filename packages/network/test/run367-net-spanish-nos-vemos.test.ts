import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("net-spanish-nos-vemos", () => {
  test("net-spanish-nos-vemos", () => {
    expect(isSpanishText("nos vemos pronto")).toBe(true);
    expect(isSpanishText("hello there friend")).toBe(false);
  });
});
