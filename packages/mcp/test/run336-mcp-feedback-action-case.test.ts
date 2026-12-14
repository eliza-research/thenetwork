import { describe, expect, test } from "vitest";
import { defaultApps } from "../src/apps.ts";
import { checkArgs } from "../src/tools.ts";

describe("mcp-feedback-action-case", () => {
  test("mcp-feedback-action-case", () => {
    const host = defaultApps().ntwrk;
    expect(checkArgs("get_updates", { feedback: { recId: "rec1", action: "Liked" } }, ["ntwrk"], host)).toMatchObject({ ok: true, feedback: { recId: "rec1", action: "liked" } });
    expect(checkArgs("get_updates", { feedback: { recId: "rec1", action: "bogus" } }, ["ntwrk"], host).ok).toBe(false);
  });
});
