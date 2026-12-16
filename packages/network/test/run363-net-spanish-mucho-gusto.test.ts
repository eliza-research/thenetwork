import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("net-spanish-mucho-gusto", () => {
  test("net-spanish-mucho-gusto", () => {
    expect(isSpanishText("mucho gusto")).toBe(true);
    expect(isSpanishText("nice to meet you")).toBe(false);
  });
});
