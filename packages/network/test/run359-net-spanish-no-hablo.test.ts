import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("net-spanish-no-hablo", () => {
  test("net-spanish-no-hablo", () => {
    expect(isSpanishText("no hablo ingles")).toBe(true);
    expect(isSpanishText("hello there")).toBe(false);
  });
});
