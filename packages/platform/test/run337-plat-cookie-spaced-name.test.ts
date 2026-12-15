import { describe, expect, test } from "vitest";
import { parseCookies } from "../src/api.ts";

describe("plat-cookie-spaced-name", () => {
  test("plat-cookie-spaced-name", () => {
    expect(parseCookies("a b=1; good=2").has("a b")).toBe(false);
    expect(parseCookies("a b=1; good=2").get("good")).toBe("2");
    expect(parseCookies("session=abc").get("session")).toBe("abc");
  });
});
