import { describe, expect, test } from "vitest";
import { classifyFailure } from "../src/blooio/client.ts";

describe("bloo-classify-device-offline", () => {
  test("bloo-classify-device-offline", () => {
    expect(classifyFailure(400, "device_offline")).toBe("retryable");
    expect(classifyFailure(400, "phone_offline")).toBe("retryable");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
    expect(classifyFailure(503, "device_offline")).toBe("retryable");
    expect(classifyFailure(503, "phone_offline")).toBe("retryable");
  });
});
