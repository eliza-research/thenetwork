import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-child-support-garnishment", () => {
  test("mcp-leaks-child-support-garnishment", () => {
    expect(outputLeaks("a note about child support arrears here")).not.toEqual([]);
    expect(outputLeaks("a note about wage garnishment here")).not.toEqual([]);
    expect(outputLeaks("a note about child-support-arrears here")).not.toEqual([]);
    expect(outputLeaks("a friendly note about dinner")).toEqual([]);
  });
});
