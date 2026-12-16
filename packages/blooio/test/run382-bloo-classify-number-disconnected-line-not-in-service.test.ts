import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-number-disconnected-line-not-in-service", () => {
  test("bloo-classify-number-disconnected-line-not-in-service", () => {
    expect(classifyFailure(503, "number_disconnected")).toBe("invalid");
    expect(classifyFailure(503, "line_not_in_service")).toBe("invalid");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
