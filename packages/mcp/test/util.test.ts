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
  });

  test("isLoopbackHost reads the whole 127.0.0.0/8 block as loopback", () => {
    expect(isLoopbackHost("127.0.0.2")).toBe(true);
    expect(isLoopbackHost("127.1.2.3")).toBe(true);
    expect(isLoopbackHost("127.255.255.254")).toBe(true);
    expect(isLoopbackHost("128.0.0.1")).toBe(false);
    expect(isLoopbackHost("127.0.0.256")).toBe(false);
    expect(isLoopbackHost("127.0.0")).toBe(false);
    expect(isLoopbackHost("127.0.0.1.5")).toBe(false);
    expect(isLoopbackHost("0127.0.0.1")).toBe(false);
    expect(isLoopbackHost("127.01.0.1")).toBe(false);
    expect(isLoopbackHost("0.0.0.0")).toBe(false);
    expect(isLoopbackHost("127.0.0.1.evil.example")).toBe(false);
  });
});
