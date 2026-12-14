import { describe, expect, test } from "vitest";
import { defaultApps } from "../src/apps.ts";
import { connectionOf } from "../src/tools.ts";

describe("mcp-tools-connection-empty-scopes", () => {
  test("mcp-tools-connection-empty-scopes", () => {
    const host = defaultApps().ntwrk; expect(connectionOf(host, "full", []).phase).toBe("Anonymous");
    expect(connectionOf(host, "full", ["membership:read"]).phase).toBe("Connected"); expect(connectionOf(host, "full", null).phase).toBe("Anonymous");
  });
});
