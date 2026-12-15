import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("net-spanish-gracias", () => {
  test("net-spanish-gracias", () => {
    expect(isSpanishText("muchas gracias")).toBe(true);
    expect(isSpanishText("buenas")).toBe(true);
    expect(isSpanishText("thank you so much")).toBe(false);
  });
});
