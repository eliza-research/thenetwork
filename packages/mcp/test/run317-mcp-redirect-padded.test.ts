import { describe, expect, test } from "vitest";
import { redirectUriAllowed } from "../src/handler.ts";

describe("mcp-redirect-padded", () => {
  test("mcp-redirect-padded", () => {
    expect(redirectUriAllowed(" https://example.com/cb ")).toBe(false);
    expect(redirectUriAllowed("https://example.com/cb")).toBe(true);
  });
});
