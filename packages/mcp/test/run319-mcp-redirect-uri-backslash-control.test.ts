import { describe, expect, test } from "vitest";
import { redirectUriAllowed } from "../src/handler.ts";

describe("mcp-redirect-uri-backslash-control", () => {
  test("mcp-redirect-uri-backslash-control", () => {
    expect(redirectUriAllowed("https://example.com\\@evil.example/cb")).toBe(false);
    expect(redirectUriAllowed("https://example.com/cb\u0007")).toBe(false);
    expect(redirectUriAllowed("https://example.com/cb")).toBe(true);
  });
});
