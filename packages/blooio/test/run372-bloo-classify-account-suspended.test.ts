import { describe, expect, test } from "vitest";
import { classifyFailure } from "../src/blooio/client.ts";

describe("bloo-classify-account-suspended", () => {
  test("bloo-classify-account-suspended", () => {
    expect(classifyFailure(400, "account_suspended")).toBe("blocked");
    expect(classifyFailure(400, "line_suspended")).toBe("blocked");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
    expect(classifyFailure(503, "account_suspended")).toBe("blocked");
    expect(classifyFailure(503, "line_suspended")).toBe("blocked");
  });
});
