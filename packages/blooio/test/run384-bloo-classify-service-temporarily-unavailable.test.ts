import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-service-temporarily-unavailable", () => {
  test("bloo-classify-service-temporarily-unavailable", () => {
    expect(classifyFailure(400, "service_unavailable")).toBe("retryable");
    expect(classifyFailure(503, "temporarily_unavailable")).toBe("retryable");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
