import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-court-order-proceedings", () => {
  test("mcp-leaks-court-order-proceedings", () => {
    expect(outputLeaks("a note about court order here")).not.toEqual([]);
    expect(outputLeaks("a note about legal proceedings here")).not.toEqual([]);
    expect(outputLeaks("a note about court-order here")).not.toEqual([]);
    expect(outputLeaks("a friendly note about dinner")).toEqual([]);
  });
});
