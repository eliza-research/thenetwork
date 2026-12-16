import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("net-spanish-cuidate", () => {
  test("net-spanish-cuidate", () => {
    expect(isSpanishText("cuídate mucho")).toBe(true);
    expect(isSpanishText("hello there friend")).toBe(false);
  });
});
