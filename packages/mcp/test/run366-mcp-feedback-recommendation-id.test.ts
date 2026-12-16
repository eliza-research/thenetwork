import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-feedback-recommendation-id", () => {
  test("mcp-feedback-recommendation-id", () => {
    const host = defaultApps().slop;
    const result = checkArgs("get_updates", { feedback: { recommendationId: "rec-123", action: "liked" } }, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.feedback?.recId).toBe("rec-123");
  });
});
