import { describe, expect, test } from "vitest";
import { classifyFailure } from "../src/blooio/client.ts";

describe("bloo-classify-account-frozen-workspace-suspended", () => {
  test("bloo-classify-account-frozen-workspace-suspended", () => {
    expect(classifyFailure(400, "account_frozen")).toBe("blocked");
    expect(classifyFailure(503, "workspace_suspended")).toBe("blocked");
    expect(classifyFailure(400, "account-frozen")).toBe("blocked");
    expect(classifyFailure(400, "ACCOUNT_FROZEN")).toBe("blocked");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
