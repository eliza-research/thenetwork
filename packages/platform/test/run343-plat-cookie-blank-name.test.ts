import { describe, expect, test } from "vitest";
import { parseCookies } from "../src/api.ts";

describe("plat-cookie-blank-name", () => {
  test("plat-cookie-blank-name", () => {
    const cookies = parseCookies(" =x; session=abc");
    expect(cookies.has("")).toBe(false);
    expect(cookies.get("session")).toBe("abc");
  });
});
