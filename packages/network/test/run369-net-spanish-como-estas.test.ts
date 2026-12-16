import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("net-spanish-como-estas", () => {
  test("net-spanish-como-estas", () => {
    expect(isSpanishText("cómo estás, soy Ana")).toBe(true);
    expect(isSpanishText("hello there friend")).toBe(false);
  });
});
