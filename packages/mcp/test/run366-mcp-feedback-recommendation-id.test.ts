import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-feedback-recommendation-id", () => {
  test("mcp-feedback-recommendation-id", () => {
    const host = defaultApps().slop;
    const result = checkArgs("get_updates", { feedback: { recommendationId: "rec-123", action: "liked" } }, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.feedback?.recId).toBe("rec-123");
    const frozen = Object.freeze({ feedback: Object.freeze({ recommendationId: "rec-9", action: "liked" }) });
    const frozenResult = checkArgs("get_updates", frozen, ["slop"], host);
    expect(frozenResult.ok).toBe(true); if (frozenResult.ok) expect(frozenResult.feedback?.recId).toBe("rec-9");
    const rejectedInput = { feedback: { recommendationId: "rec-9", action: "liked" }, bogus: 1 };
    expect(checkArgs("get_updates", rejectedInput, ["slop"], host).ok).toBe(false);
    expect(rejectedInput.feedback).toEqual({ recommendationId: "rec-9", action: "liked" });
  });
});
