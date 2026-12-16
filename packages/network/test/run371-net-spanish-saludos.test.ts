import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("net-spanish-saludos", () => {
  test("net-spanish-saludos", () => {
    expect(isSpanishText("saludos desde la ciudad")).toBe(true);
    expect(isSpanishText("hello there friend")).toBe(false);
  });
});
