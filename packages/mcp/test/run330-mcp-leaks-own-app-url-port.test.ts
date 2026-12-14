import { describe, expect, test } from "vitest";
import { passesOutputGate } from "../src/leaks.ts";

describe("mcp-leaks-own-app-url-port", () => {
  test("mcp-leaks-own-app-url-port", () => {
    expect(passesOutputGate("See https://peon.biz:8443/lanes for details")).toBe(true);
    expect(passesOutputGate("See https://peon.biz/lanes for details")).toBe(true); expect(passesOutputGate("See https://evil.example/lanes for details")).toBe(false);
  });
});
