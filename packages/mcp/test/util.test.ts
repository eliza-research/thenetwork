import { describe, expect, test } from "vitest";
import { cookieValue, isLoopbackHost, pkceS256, readForm, validChallenge } from "../src/util.ts";

describe("mcp util security guards", () => {
  test("readForm requires exact application/x-www-form-urlencoded media type", async () => {
    const valid = new Request("https://example.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
      body: "grant_type=authorization_code",
    });
    expect((await readForm(valid))?.get("grant_type")).toBe("authorization_code");

    const spoofed = new Request("https://example.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded-evil" },
      body: "grant_type=authorization_code",
    });
    expect(await readForm(spoofed)).toBeUndefined();
  });

  test("validChallenge enforces canonical 32-byte base64url trailing zero bits", () => {
    expect(validChallenge(pkceS256("a".repeat(43)))).toBe(true);
    expect(validChallenge("A".repeat(42) + "B")).toBe(false);
    expect(validChallenge("A".repeat(42) + "A")).toBe(true);
  });

  test("cookieValue unwraps a DQUOTE-wrapped cookie-value (RFC 6265)", () => {
    expect(cookieValue('mcp_auth="abc"', "mcp_auth")).toBe("abc");
    expect(cookieValue('mcp_auth=""', "mcp_auth")).toBe("");
    expect(cookieValue('other=1; mcp_auth="tok=1"', "mcp_auth")).toBe("tok=1");
    expect(cookieValue('mcp_auth="abc%20def"', "mcp_auth")).toBe("abc def");
    // Unpaired or percent-encoded quotes are part of the value, not wrapping.
    expect(cookieValue('mcp_auth="abc', "mcp_auth")).toBe('"abc');
    expect(cookieValue("mcp_auth=%22abc%22", "mcp_auth")).toBe('"abc"');
    expect(cookieValue("mcp_auth=abc", "mcp_auth")).toBe("abc");
    expect(cookieValue("other=1", "mcp_auth")).toBeUndefined();
  });

  test("isLoopbackHost handles case-insensitive localhost", () => {
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("LOCALHOST")).toBe(true);
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("[::1]")).toBe(true);
    expect(isLoopbackHost("localhost.")).toBe(true);
    expect(isLoopbackHost("app.localhost")).toBe(true);
    expect(isLoopbackHost("app.localhost.")).toBe(true);
    expect(isLoopbackHost("localhost.evil.example")).toBe(false);
    expect(isLoopbackHost("evil-localhost.example")).toBe(false);
    expect(isLoopbackHost(".localhost")).toBe(false);
    expect(isLoopbackHost("example.com")).toBe(false);
  });
});
