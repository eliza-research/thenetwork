import { describe, expect, test } from "vitest";
import { cookieValue } from "../src/util.ts";

describe("mcp-cookie-name-padded", () => {
  test("mcp-cookie-name-padded", () => {
    expect(cookieValue("sid=abc; theme=dark", " sid ")).toBe("abc");
  });
});
