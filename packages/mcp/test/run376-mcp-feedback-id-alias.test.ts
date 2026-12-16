import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-feedback-id-alias", () => {
  test("mcp-feedback-id-alias", () => {
    const host = defaultApps().slop;
    const input = Object.freeze({"feedback": {"id": "rec1", "action": "liked"}});
    const result = checkArgs("get_updates", input, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.feedback?.recId).toBe("rec1");
    expect("id" in (input as Record<string, Record<string, unknown>>).feedback).toBe(true);
    expect("recId" in (input as Record<string, Record<string, unknown>>).feedback).toBe(false);
  });
});
