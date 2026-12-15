import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-cfg-env-id", () => {
  test("mcp-leaks-cfg-env-id", () => {
    expect(outputLeaks("the config cfg_abc123 changed on Friday")).toContain("internal_id");
    expect(outputLeaks("environment env_xyz789 is still open")).toContain("internal_id");
    expect(outputLeaks("a friendly dinner on Friday evening")).toEqual([]);
  });
});
