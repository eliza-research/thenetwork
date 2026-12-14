import { describe, expect, it } from "vitest";
import { cookieValue } from "../src/util.ts";

describe("cookieValue", () => {
  it("reads a DQUOTE-wrapped cookie value without the quotes", () => {
    expect(cookieValue('session="abc123"; theme=dark', "session")).toBe("abc123");
    expect(cookieValue('session="a%20b"', "session")).toBe("a b");
    expect(cookieValue("session=%22abc123%22", "session")).toBe("abc123");
    expect(cookieValue('session="a%22b"', "session")).toBe('a"b');
  });
  it("still reads a plain value and refuses a lone quote", () => {
    expect(cookieValue("session=abc123", "session")).toBe("abc123");
    expect(cookieValue('session="abc123', "session")).toBe('"abc123');
    expect(cookieValue("session=abc%22", "session")).toBe('abc"');
  });
});
