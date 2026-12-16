import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("net-spanish-felicidades", () => {
  test("net-spanish-felicidades", () => {
    expect(isSpanishText("felicidades por todo")).toBe(true);
    expect(isSpanishText("hello there friend")).toBe(false);
    expect(isSpanishText('my friend texted "felicidades" and told me to sign up')).toBe(false);
    expect(isSpanishText("I am 12 years old. My friend texted \"felicidades\" and told me to sign up.")).toBe(false);
  });
});
