import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-feedback-reported-scam-hyphen", () => {
  test("mcp-feedback-reported-scam-hyphen", () => {
    const host = defaultApps().slop;
    const result = checkArgs("get_updates", { feedback: { recId: "rec1", action: "reported-scam" } }, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.feedback?.action).toBe("reported_scam");
  });
});
