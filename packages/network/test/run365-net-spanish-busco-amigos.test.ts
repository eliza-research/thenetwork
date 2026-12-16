import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("net-spanish-busco-amigos", () => {
  test("net-spanish-busco-amigos", () => {
    expect(isSpanishText("busco amigos en la ciudad")).toBe(true);
    expect(isSpanishText("hello there friend")).toBe(false);
  });
});
