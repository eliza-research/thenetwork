import { describe, expect, test } from "vitest";
import { connectionOf } from "../src/tools.ts";

describe("mcp-connection-senttoday", () => {
  test("mcp-connection-senttoday", () => {
    import { defaultApps } from "../src/apps.ts";
    expect(connectionOf(defaultApps().ntwrk, "full", null, Number.NaN).sentToday).toBe(0);
    expect(connectionOf(defaultApps().ntwrk, "full", null, -3).sentToday).toBe(0);
  });
});
