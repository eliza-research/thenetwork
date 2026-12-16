import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-context-update-token-camel", () => {
  test("mcp-context-update-token-camel", () => {
    const host = defaultApps().slop;
    const result = checkArgs("get_context", { include: ["status"], updateToken: "T-7F3K9Q" }, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.token).toBe("T-7F3K9Q");
    const args = Object.freeze({ include: ["status"], updateToken: "T-7F3K9Q" });
    const frozen = checkArgs("get_context", args, ["slop"], host);
    expect(frozen.ok).toBe(true);
    expect(args.updateToken).toBe("T-7F3K9Q");
    expect("update_token" in args).toBe(false);
  });
});
