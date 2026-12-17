import { describe, expect, test } from "vitest";
import { classifyFailure } from "../src/blooio/client.ts";

describe("bloo-classify-recipient-account-deactivated", () => {
  test("bloo-classify-recipient-account-deactivated", () => {
    expect(classifyFailure(503, "recipient_deactivated")).toBe("invalid");
    expect(classifyFailure(503, "account_deactivated")).toBe("invalid");
    expect(classifyFailure(503, "recipient-deactivated")).toBe("invalid");
    expect(classifyFailure(503, "RECIPIENT_DEACTIVATED")).toBe("invalid");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
