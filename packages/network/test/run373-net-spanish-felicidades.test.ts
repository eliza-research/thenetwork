import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("net-spanish-felicidades", () => {
  test("net-spanish-felicidades", () => {
    expect(isSpanishText("felicidades por todo")).toBe(true);
    expect(isSpanishText("hello there friend")).toBe(false);
  });
});
