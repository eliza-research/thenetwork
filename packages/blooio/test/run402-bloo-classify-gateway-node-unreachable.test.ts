import { describe, expect, test } from "vitest";
import { classifyFailure } from "../src/blooio/client.ts";

describe("bloo-classify-gateway-node-unreachable", () => {
  test("bloo-classify-gateway-node-unreachable", () => {
    expect(classifyFailure(400, "gateway_unreachable")).toBe("retryable");
    expect(classifyFailure(503, "node_unavailable")).toBe("retryable");
    expect(classifyFailure(400, "gateway-unreachable")).toBe("retryable");
    expect(classifyFailure(400, "GATEWAY_UNREACHABLE")).toBe("retryable");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
