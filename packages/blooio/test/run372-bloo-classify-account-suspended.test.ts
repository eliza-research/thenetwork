import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-account-suspended", () => {
  test("bloo-classify-account-suspended", () => {
    expect(classifyFailure(400, "account_suspended")).toBe("blocked");
    expect(classifyFailure(400, "line_suspended")).toBe("blocked");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
