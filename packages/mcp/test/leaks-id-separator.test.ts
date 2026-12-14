import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("internal id separator spellings", () => {
  test("an id rewritten with another separator still trips the gate", () => {
    expect(outputLeaks("member mem-12345 joined")).toContain("internal_id");
    expect(outputLeaks("member mem:12345 joined")).toContain("internal_id");
    expect(outputLeaks("member mem.12345 joined")).toContain("internal_id");
    expect(outputLeaks("opportunity opp-abcdef opened")).toContain("internal_id");
    expect(outputLeaks("member mem-123 joined")).toContain("internal_id");
    expect(outputLeaks("plan-abc123 leaked")).toContain("internal_id");
  });

  test("ordinary prose with short hyphenated words passes", () => {
    expect(outputLeaks("act-1 of the play starts at noon")).not.toContain("internal_id");
    expect(outputLeaks("the plan is ready for friday")).not.toContain("internal_id");
    expect(outputLeaks("the iso-8601 timestamp format")).not.toContain("internal_id");
    expect(outputLeaks("our plan-2026 roadmap")).not.toContain("internal_id");
    expect(outputLeaks("tag-2024 photos")).not.toContain("internal_id");
    expect(outputLeaks("ep-12345 aired")).not.toContain("internal_id");
    expect(outputLeaks("ex-ample given")).not.toContain("internal_id");
    expect(outputLeaks("member mem_12345 joined")).toContain("internal_id");
  });
});
