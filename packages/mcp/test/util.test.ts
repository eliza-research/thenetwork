import { describe, expect, test } from "vitest";
import { isLoopbackHost, pkceS256, readForm, readJson, validChallenge } from "../src/util.ts";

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

  test("readJson requires exact application/json media type", async () => {
    const valid = new Request("https://example.com/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ redirect_uris: ["https://example.com/cb"] }),
    });
    expect((await readJson(valid))?.redirect_uris).toEqual(["https://example.com/cb"]);

    // A text/plain body is a CORS simple request: a cross-site page can send it
    // without preflight, so it must not be read as a JSON registration.
    for (const contentType of ["text/plain", "application/x-www-form-urlencoded", "application/json-evil"]) {
      const spoofed = new Request("https://example.com/oauth/register", {
        method: "POST",
        headers: { "content-type": contentType },
        body: JSON.stringify({ redirect_uris: ["https://example.com/cb"] }),
      });
      expect(await readJson(spoofed)).toBeUndefined();
    }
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
});
