import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-feedback-rec-id-snake", () => {
  test("mcp-feedback-rec-id-snake", () => {
    const host = defaultApps().slop;
    const result = checkArgs("get_updates", { feedback: { rec_id: "rec1", action: "dismissed" } }, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.feedback?.recId).toBe("rec1");
  });
});
