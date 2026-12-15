import { describe, expect, test } from "vitest";
import { publicStatus } from "../src/hooks.ts";

describe("mcp-public-status-blank-review", () => {
  test("mcp-public-status-blank-review", () => {
    expect(publicStatus("active" as never, "   ")).toBe("active");
    expect(publicStatus("active" as never, "held")).toBe("on_hold");
  });
});
