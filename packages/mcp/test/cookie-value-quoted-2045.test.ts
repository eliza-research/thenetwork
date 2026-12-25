import { describe, expect, test } from "vitest";
import { cookieValue } from "../src/util.ts";

describe("cookieValue with a quoted value", () => {
  test("the wrapping quotes are not part of the value", () => {
    expect(cookieValue('session="abc123"; theme=dark', "session")).toBe("abc123");
    expect(cookieValue('session="a%20b"', "session")).toBe("a b");
    expect(cookieValue('session=""', "session")).toBe("");
  });

  test("unquoted values are unchanged", () => {
    expect(cookieValue("session=abc123; theme=dark", "session")).toBe("abc123");
    expect(cookieValue('session="abc', "session")).toBe('"abc');
    expect(cookieValue("theme=dark", "session")).toBeUndefined();
  });
});
