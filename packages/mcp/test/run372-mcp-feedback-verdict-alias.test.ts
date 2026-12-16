import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-feedback-verdict-alias", () => {
  test("mcp-feedback-verdict-alias", () => {
    const host = defaultApps().slop;
    const result = checkArgs("get_updates", { feedback: { recId: "rec1", verdict: "liked" } }, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.feedback?.action).toBe("liked");
    const feedback = Object.freeze({ recId: "rec1", verdict: "liked" });
    const frozen = checkArgs("get_updates", Object.freeze({ feedback }), ["slop"], host);
    expect(frozen.ok).toBe(true);
    expect(feedback.verdict).toBe("liked");
    expect("action" in feedback).toBe(false);
  });
});
