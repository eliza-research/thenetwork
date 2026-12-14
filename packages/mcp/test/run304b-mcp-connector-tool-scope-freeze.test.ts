import { describe, expect, test } from "vitest";
import { connectorTool, TOOL_SCOPE } from "../src/tools.ts";

describe("mcp connector tool/scope freeze", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(connectorTool)).toBe(true);
    expect(Object.isFrozen(TOOL_SCOPE)).toBe(true);
    expect(() => (TOOL_SCOPE as Record<string, unknown>).read_profile = null).toThrow();
    expect(connectorTool.app_info).toBe("AppInfoTool");
  });
});
