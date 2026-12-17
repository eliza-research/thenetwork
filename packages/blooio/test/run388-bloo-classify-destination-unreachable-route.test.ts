import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-destination-unreachable-route", () => {
  test("bloo-classify-destination-unreachable-route", () => {
    expect(classifyFailure(400, "destination_unreachable")).toBe("retryable");
    expect(classifyFailure(503, "route_unavailable")).toBe("retryable");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
