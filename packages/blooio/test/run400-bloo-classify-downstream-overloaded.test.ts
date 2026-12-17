import { describe, expect, test } from "vitest";
import { classifyFailure } from "../src/blooio/client.ts";

describe("bloo-classify-downstream-overloaded", () => {
  test("bloo-classify-downstream-overloaded", () => {
    expect(classifyFailure(400, "downstream_unavailable")).toBe("retryable");
    expect(classifyFailure(503, "service_overloaded")).toBe("retryable");
    expect(classifyFailure(400, "downstream-unavailable")).toBe("retryable");
    expect(classifyFailure(400, "DOWNSTREAM_UNAVAILABLE")).toBe("retryable");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
