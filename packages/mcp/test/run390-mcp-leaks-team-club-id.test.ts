import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-team-club-id", () => {
  test("mcp-leaks-team-club-id", () => {
    expect(outputLeaks("see team_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("see club_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("a friendly note about dinner")).not.toContain("internal_id");
  });
});
