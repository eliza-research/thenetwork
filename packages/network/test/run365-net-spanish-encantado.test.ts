import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("net-spanish-encantado", () => {
  test("net-spanish-encantado", () => {
    expect(isSpanishText("encantado de conocerte")).toBe(true);
    expect(isSpanishText("hello there friend")).toBe(false);
    expect(isSpanishText("estamos encantados de conocerte")).toBe(true);
    expect(isSpanishText("encantadísima de conocerte")).toBe(true);
    expect(isSpanishText("encantadas de conocerte")).toBe(true);
  });
});
