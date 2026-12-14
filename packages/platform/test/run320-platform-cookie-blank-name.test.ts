import { describe, expect, test } from "vitest";
import { parseCookies } from "../src/api.ts";

describe("platform-cookie-blank-name", () => {
  test("platform-cookie-blank-name", () => {
    expect(parseCookies(" =x; a=1").has("")).toBe(false);
    expect(parseCookies(" =x; a=1").get("a")).toBe("1");
    expect(parseCookies("a=1; b=2").get("b")).toBe("2");
  });
});
