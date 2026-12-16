import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("net-spanish-hasta-pronto", () => {
  test("net-spanish-hasta-pronto", () => {
    expect(isSpanishText("hasta pronto, amigo")).toBe(true);
    expect(isSpanishText("hello there friend")).toBe(false);
  });
});
