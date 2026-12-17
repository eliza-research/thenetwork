import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-alimony-spousal-support", () => {
  test("mcp-leaks-alimony-spousal-support", () => {
    expect(outputLeaks("a note about alimony payments here")).not.toEqual([]);
    expect(outputLeaks("a note about spousal support here")).not.toEqual([]);
    expect(outputLeaks("a note about alimony-payments here")).not.toEqual([]);
    expect(outputLeaks("a note about alimony_payments here")).not.toEqual([]);
    expect(outputLeaks("a friendly note about dinner")).toEqual([]);
    expect(outputLeaks("a note about alimony payment here")).not.toEqual([]);
    expect(outputLeaks("a note about alimony-payment here")).not.toEqual([]);
    expect(outputLeaks("a note about alimony_payment here")).not.toEqual([]);
  });
});
