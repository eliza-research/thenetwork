import { describe, expect, test } from "vitest";
import { parseEmulatePort } from "./lib/emulate-stack.ts";

describe("parseEmulatePort decimal spelling", () => {
  test("a hex, exponent or decimal-point port falls back instead of naming another port", () => {
    expect(parseEmulatePort("0x1388", 4999)).toBe(4999);
    expect(parseEmulatePort("5e3", 4999)).toBe(4999);
    expect(parseEmulatePort("5000.0", 4999)).toBe(4999);
    expect(parseEmulatePort("+5000", 4999)).toBe(4999);
  });

  test("a plain decimal port still reads as itself", () => {
    expect(parseEmulatePort("5000", 4999)).toBe(5000);
    expect(parseEmulatePort(" 5001 ", 4999)).toBe(5001);
    expect(parseEmulatePort("0", 4999)).toBe(0);
    expect(parseEmulatePort("65536", 4999)).toBe(4999);
    expect(parseEmulatePort(undefined, 4999)).toBe(4999);
  });
});
