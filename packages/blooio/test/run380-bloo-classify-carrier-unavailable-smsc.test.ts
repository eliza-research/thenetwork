import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-carrier-unavailable-smsc", () => {
  test("bloo-classify-carrier-unavailable-smsc", () => {
    expect(classifyFailure(400, "carrier_unavailable")).toBe("retryable");
    expect(classifyFailure(503, "smsc_error")).toBe("retryable");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
