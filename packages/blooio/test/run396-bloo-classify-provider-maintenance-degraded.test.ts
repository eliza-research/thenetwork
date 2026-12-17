import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-provider-maintenance-degraded", () => {
  test("bloo-classify-provider-maintenance-degraded", () => {
    expect(classifyFailure(400, "provider_maintenance")).toBe("retryable");
    expect(classifyFailure(503, "service_degraded")).toBe("retryable");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
