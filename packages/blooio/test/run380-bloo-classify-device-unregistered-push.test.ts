import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-device-unregistered-push", () => {
  test("bloo-classify-device-unregistered-push", () => {
    expect(classifyFailure(503, "device_unregistered")).toBe("invalid");
    expect(classifyFailure(503, "push_token_invalid")).toBe("invalid");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
