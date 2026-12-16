import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-feedback-decision-alias", () => {
  test("mcp-feedback-decision-alias", () => {
    const host = defaultApps().slop;
    const input = Object.freeze({"feedback": {"recId": "rec1", "decision": "liked"}});
    const result = checkArgs("get_updates", input, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.feedback?.action).toBe("liked");
    expect("decision" in (input as Record<string, Record<string, unknown>>).feedback).toBe(true);
    expect("action" in (input as Record<string, Record<string, unknown>>).feedback).toBe(false);
  });
});
