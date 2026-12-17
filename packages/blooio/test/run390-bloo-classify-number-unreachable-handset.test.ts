import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-number-unreachable-handset", () => {
  test("bloo-classify-number-unreachable-handset", () => {
    expect(classifyFailure(400, "number_not_reachable")).toBe("retryable");
    expect(classifyFailure(503, "handset_unreachable")).toBe("retryable");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
