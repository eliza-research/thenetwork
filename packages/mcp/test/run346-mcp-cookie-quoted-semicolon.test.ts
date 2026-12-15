import { describe, expect, test } from "vitest";
import { cookieValue } from "../src/util.ts";

describe("mcp-cookie-quoted-semicolon", () => {
  test("mcp-cookie-quoted-semicolon", () => {
    expect(cookieValue('sid="a;b"; theme=dark', "sid")).toBe('"a;b"');
    expect(cookieValue("sid=abc; theme=dark", "theme")).toBe("dark");
    expect(cookieValue("sid=abc", "missing")).toBeUndefined();
  });
});
