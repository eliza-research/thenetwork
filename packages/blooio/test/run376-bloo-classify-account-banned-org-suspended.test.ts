import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-account-banned-org-suspended", () => {
  test("bloo-classify-account-banned-org-suspended", () => {
    expect(classifyFailure(400, "account_banned")).toBe("blocked");
    expect(classifyFailure(503, "organization_suspended")).toBe("blocked");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
