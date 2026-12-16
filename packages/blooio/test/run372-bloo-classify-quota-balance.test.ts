import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-quota-balance", () => {
  test("bloo-classify-quota-balance", () => {
    expect(classifyFailure(400, "quota_exceeded")).toBe("blocked");
    expect(classifyFailure(400, "insufficient_balance")).toBe("blocked");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
