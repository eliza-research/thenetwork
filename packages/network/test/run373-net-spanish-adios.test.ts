import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("net-spanish-adios", () => {
  test("net-spanish-adios", () => {
    expect(isSpanishText("adios amigo")).toBe(true);
    expect(isSpanishText("hello there friend")).toBe(false);
  });
});
