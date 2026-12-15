import { describe, expect, test } from "vitest";
import { cookieValue } from "../src/util.ts";

describe("mcp-cookie-name-case", () => {
  test("mcp-cookie-name-case", () => {
    expect(cookieValue("Session=abc123; theme=dark", "session")).toBe("abc123");
    expect(cookieValue("session=abc123", "session")).toBe("abc123");
    expect(cookieValue("theme=dark", "session")).toBeUndefined();
  });
});
