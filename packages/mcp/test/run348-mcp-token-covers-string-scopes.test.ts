import { describe, expect, test } from "vitest";
import { connectionOf, tokenCovers } from "../src/tools.ts";

describe("mcp-token-covers-string-scopes", () => {
  test("mcp-token-covers-string-scopes", () => {
    expect(tokenCovers("read_profile", "profile:read" as never)).toBe(false);
    expect(tokenCovers("read_profile", ["profile:read"])).toBe(true);
    expect(tokenCovers("read_profile", [])).toBe(false);
  });
  test("run349 follow-up", () => {
    const conn = connectionOf({ id: "chatgpt" } as never, "web" as never, "profile:write profile:read photos:use" as never);
    expect(conn.hasWrite).toBe(false);
    expect(conn.hasProfileRead).toBe(false);
    expect(conn.hasPhotos).toBe(false);
  });
});
