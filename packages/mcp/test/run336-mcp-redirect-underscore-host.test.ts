import { describe, expect, test } from "vitest";
import { redirectUriAllowed } from "../src/handler.ts";

describe("mcp-redirect-underscore-host", () => {
  test("mcp-redirect-underscore-host", () => {
    expect(redirectUriAllowed("https://foo_bar.example.com/callback")).toBe(false);
    expect(redirectUriAllowed("https://foo-bar.example.com/callback")).toBe(true);
    expect(redirectUriAllowed("http://localhost:3000/callback")).toBe(true);
  });
});
