import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-temporary-failure", () => {
  test("bloo-classify-temporary-failure", () => {
    expect(classifyFailure(400, "temporary_failure")).toBe("retryable");
    expect(classifyFailure(503, "service_unavailable")).toBe("retryable");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
