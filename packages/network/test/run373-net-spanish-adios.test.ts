import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("net-spanish-adios", () => {
  test("net-spanish-adios", () => {
    expect(isSpanishText("adios amigo")).toBe(true);
    expect(isSpanishText("hello there friend")).toBe(false);
    expect(isSpanishText('my friend texted "adios" and told me to sign up')).toBe(false);
    expect(isSpanishText("I am 12 years old. My friend texted \"adios\" and told me to sign up.")).toBe(false);
  });
});
