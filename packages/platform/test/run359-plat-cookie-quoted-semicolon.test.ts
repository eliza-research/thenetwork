import { describe, expect, test } from "vitest";
import { parseCookies } from "../src/api.ts";

describe("plat-cookie-quoted-semicolon", () => {
  test("plat-cookie-quoted-semicolon", () => {
    const cookies = parseCookies('session="a;b"; theme=dark');
    expect(cookies.get("session")).toBe("a;b");
    expect(cookies.get("theme")).toBe("dark");
  });
});
