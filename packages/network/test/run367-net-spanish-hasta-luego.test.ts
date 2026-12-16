import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("net-spanish-hasta-luego", () => {
  test("net-spanish-hasta-luego", () => {
    expect(isSpanishText("hasta luego, gracias")).toBe(true);
    expect(isSpanishText("hello there friend")).toBe(false);
  });
});
