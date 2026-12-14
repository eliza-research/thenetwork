import { describe, expect, test } from "vitest";
import { passesOutputGate } from "../src/leaks.ts";

describe("mcp-leaks-own-app-query-url", () => {
  test("mcp-leaks-own-app-query-url", () => {
    expect(passesOutputGate("Join at https://peon.biz/join?ref=abc today")).toBe(true);
    expect(passesOutputGate("Join at https://peon.biz/join today")).toBe(true);
  });
});
