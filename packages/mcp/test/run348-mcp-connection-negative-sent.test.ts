import { describe, expect, test } from "vitest";
import { connectionOf } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-connection-negative-sent", () => {
  test("mcp-connection-negative-sent", () => {
    const host = defaultApps().ntwrk;
    expect(connectionOf(host, "full", ["membership:read"], -3).sentToday).toBe(0);
    expect(connectionOf(host, "full", ["membership:read"], 2).sentToday).toBe(2);
  });
});
