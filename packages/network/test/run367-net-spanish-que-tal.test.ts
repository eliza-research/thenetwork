import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("net-spanish-que-tal", () => {
  test("net-spanish-que-tal", () => {
    expect(isSpanishText("qué tal, soy Ana")).toBe(true);
    expect(isSpanishText("hello there friend")).toBe(false);
  });
});
