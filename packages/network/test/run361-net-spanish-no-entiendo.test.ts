import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("net-spanish-no-entiendo", () => {
  test("net-spanish-no-entiendo", () => {
    expect(isSpanishText("no entiendo")).toBe(true);
    expect(isSpanishText("hello there")).toBe(false);
  });
});
