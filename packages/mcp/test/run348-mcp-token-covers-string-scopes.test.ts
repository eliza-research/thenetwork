import { describe, expect, test } from "vitest";
import { tokenCovers } from "../src/tools.ts";

describe("mcp-token-covers-string-scopes", () => {
  test("mcp-token-covers-string-scopes", () => {
    expect(tokenCovers("read_profile", "profile:read" as never)).toBe(false);
    expect(tokenCovers("read_profile", ["profile:read"])).toBe(true);
    expect(tokenCovers("read_profile", [])).toBe(false);
  });
});
