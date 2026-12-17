import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-billing-plan-limit", () => {
  test("bloo-classify-billing-plan-limit", () => {
    expect(classifyFailure(400, "billing_limit_reached")).toBe("blocked");
    expect(classifyFailure(503, "plan_limit_exceeded")).toBe("blocked");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
