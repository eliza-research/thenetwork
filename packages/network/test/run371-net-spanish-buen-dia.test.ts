import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("net-spanish-buen-dia", () => {
  test("net-spanish-buen-dia", () => {
    expect(isSpanishText("buen día, soy Ana")).toBe(true);
    expect(isSpanishText("hello there friend")).toBe(false);
  });
});
