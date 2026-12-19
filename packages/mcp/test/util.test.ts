import { describe, expect, test } from "vitest";
import { isLoopbackHost, pkceS256, readForm, validChallenge } from "../src/util.ts";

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
    // IPv4-mapped loopback literals, including the canonical hostname a URL
    // parser produces for [::ffff:127.0.0.1].
    expect(isLoopbackHost(new URL("http://[::ffff:127.0.0.1]:8080/cb").hostname)).toBe(true);
    expect(isLoopbackHost("[::ffff:7f05:9]")).toBe(true);
    expect(isLoopbackHost("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackHost("[0:0:0:0:0:ffff:7f00:1]")).toBe(true);
    expect(isLoopbackHost("[::ffff:7e00:1]")).toBe(false);
    expect(isLoopbackHost("[::ffff:8080:1]")).toBe(false);
    expect(isLoopbackHost("::ffff:127.999.0.1")).toBe(false);
  });
});
