import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-upstream-timeout", () => {
  test("bloo-classify-upstream-timeout", () => {
    expect(classifyFailure(400, "upstream_timeout")).toBe("retryable");
    expect(classifyFailure(400, "provider_timeout")).toBe("retryable");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
