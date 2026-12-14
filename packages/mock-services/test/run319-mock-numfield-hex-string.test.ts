import { describe, expect, test } from "vitest";
import { numField } from "../src/http-helpers.ts";

describe("mock-numfield-hex-string", () => {
  test("mock-numfield-hex-string", () => {
    expect(numField({ n: "0x10" }, "n", -1)).toBe(-1);
    expect(numField({ n: " 12.5 " }, "n", -1)).toBe(12.5);
    expect(numField({ n: "1e3" }, "n", -1)).toBe(1000);
  });
});
