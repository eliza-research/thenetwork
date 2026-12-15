import { describe, expect, test } from "vitest";
import { cookieValue } from "../src/util.ts";

describe("mcp-cookie-blank-name", () => {
  test("mcp-cookie-blank-name", () => {
    expect(cookieValue(" =secret; sid=abc", "")).toBeUndefined();
    expect(cookieValue("sid=abc; theme=dark", "sid")).toBe("abc");
    expect(cookieValue("sid=abc; theme=dark", " sid")).toBe("abc"); expect(cookieValue("sid=abc; theme=dark", "sid ")).toBe("abc");
  });
});
