import { describe, expect, test } from "vitest";
import { cookieValue } from "../src/util.ts";

describe("mcp-cookie-duplicate-malformed-quoted", () => {
  test("mcp-cookie-duplicate-malformed-quoted", () => {
    expect(cookieValue("sid=%E0%A4%A; sid=good", "sid")).toBe("good");
    expect(cookieValue('sid="abc123"', "sid")).toBe("abc123");
    expect(cookieValue("sid=abc123", "sid")).toBe("abc123");
  });
});
