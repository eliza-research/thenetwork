import { describe, expect, test } from "vitest";
import { redirectUriAllowed } from "../src/handler.ts";

describe("mcp-redirect-single-label-host", () => {
  test("mcp-redirect-single-label-host", () => {
    expect(redirectUriAllowed("https://intranet/callback")).toBe(false);
    expect(redirectUriAllowed("https://app.example.com/callback")).toBe(true);
    expect(redirectUriAllowed("http://127.0.0.1:8080/callback")).toBe(true);
  });
});
