import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-auth-cred-id", () => {
  test("mcp-leaks-auth-cred-id", () => {
    expect(outputLeaks("see auth_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("see cred_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("a friendly note about dinner")).not.toContain("internal_id");
  });
});
