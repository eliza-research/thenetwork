import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-upstream-timeout-reset", () => {
  test("bloo-classify-upstream-timeout-reset", () => {
    expect(classifyFailure(400, "upstream_timeout")).toBe("retryable");
    expect(classifyFailure(503, "connection_reset")).toBe("retryable");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
