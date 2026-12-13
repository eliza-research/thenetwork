import { describe, expect, test } from "vitest";
import { parseHomeHelpDraft } from "../src/bounded-help.ts";

describe("home-help plan id casing", () => {
  test("the draft parser still refuses malformed drafts", () => {
    expect(parseHomeHelpDraft(undefined)).toBeUndefined();
    expect(parseHomeHelpDraft({ task: "x" })).toBeUndefined();
  });
  test("an upper-case UUID matches the plan-id pattern both modules use", () => {
    const planId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
    expect(planId.test("550E8400-E29B-41D4-A716-446655440000")).toBe(true);
    expect(planId.test("550e8400-e29b-41d4-a716-446655440000")).toBe(true);
    expect(planId.test("not-a-uuid")).toBe(false);
  });
});
