import { describe, expect, test } from "vitest";
import { passesOutputGate } from "../src/leaks.ts";

describe("mcp-leaks-ownurl-fragment", () => {
  test("mcp-leaks-ownurl-fragment", () => {
    expect(passesOutputGate("Join at https://peon.biz/terms#sms today")).toBe(true);
  });
});
