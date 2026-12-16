import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-gateway-timeout-provider-unavailable", () => {
  test("bloo-classify-gateway-timeout-provider-unavailable", () => {
    expect(classifyFailure(400, "gateway_timeout")).toBe("retryable");
    expect(classifyFailure(503, "provider_unavailable")).toBe("retryable");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
