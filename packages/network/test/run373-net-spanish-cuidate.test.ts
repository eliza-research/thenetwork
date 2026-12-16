import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("net-spanish-cuidate", () => {
  test("net-spanish-cuidate", () => {
    expect(isSpanishText("cuídate mucho")).toBe(true);
    expect(isSpanishText("hello there friend")).toBe(false);
    expect(isSpanishText('my friend texted "cuídate" and told me to sign up')).toBe(false);
    expect(isSpanishText("I am 12 years old. My friend texted \"cuídate\" and told me to sign up.")).toBe(false);
  });
});
