import { describe, expect, test } from "vitest";
import { tokenCovers } from "../src/tools.ts";

describe("mcp-token-covers-unknown-tool", () => {
  test("mcp-token-covers-unknown-tool", () => {
    expect(tokenCovers("delete_everything" as never, ["membership:read", "profile:write", "profile:read", "photos:use"])).toBe(false);
    expect(tokenCovers("app_info", [])).toBe(true);
  });
});
