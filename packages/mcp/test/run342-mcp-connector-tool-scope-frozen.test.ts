import { describe, expect, test } from "vitest";
import { connectorTool, TOOL_SCOPE } from "../src/tools.ts";

describe("mcp-connector-tool-scope-frozen", () => {
  test("mcp-connector-tool-scope-frozen", () => {
    expect(Object.isFrozen(connectorTool)).toBe(true);
    expect(Object.isFrozen(TOOL_SCOPE)).toBe(true);
    expect(TOOL_SCOPE.app_info).toBeNull();
  });
});
