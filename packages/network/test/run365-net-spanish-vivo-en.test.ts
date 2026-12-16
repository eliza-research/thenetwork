import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("net-spanish-vivo-en", () => {
  test("net-spanish-vivo-en", () => {
    expect(isSpanishText("vivo en nueva york")).toBe(true);
    expect(isSpanishText("hello there friend")).toBe(false);
  });
});
