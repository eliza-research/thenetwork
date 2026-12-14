import { describe, expect, test } from "vitest";
import { readCookie } from "../src/web/layout.ts";

describe("mock-read-cookie-malformed", () => {
  test("mock-read-cookie-malformed", () => {
    expect(readCookie(new Request("http://x/", { headers: { cookie: "twin_sess_web=%E0%A4%A" } }), "twin_sess_web")).toBeNull();
  });
});
