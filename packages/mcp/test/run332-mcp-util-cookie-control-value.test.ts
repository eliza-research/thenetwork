import { describe, expect, test } from "vitest";
import { cookieValue } from "../src/util.ts";

describe("mcp-util-cookie-control-value", () => {
  test("mcp-util-cookie-control-value", () => {
    expect(cookieValue("sid=abc%0aSet-Cookie:%20evil", "sid")).toBeUndefined(); expect(cookieValue("sid=abc%00def", "sid")).toBeUndefined();
    expect(cookieValue("sid=abc123", "sid")).toBe("abc123");
  });
});
