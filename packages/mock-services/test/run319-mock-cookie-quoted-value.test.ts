import { describe, expect, test } from "vitest";
import { readCookie } from "../src/web/layout.ts";

describe("mock-cookie-quoted-value", () => {
  test("mock-cookie-quoted-value", () => {
    const req = new Request("http://x/", { headers: { cookie: 'twin_sess_web="abc123"' } });
    expect(readCookie(req, "twin_sess_web")).toBe("abc123");
    expect(readCookie(new Request("http://x/", { headers: { cookie: "a=1" } }), "a")).toBe("1");
  });
});
