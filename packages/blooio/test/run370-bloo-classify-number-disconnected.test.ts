import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-number-disconnected", () => {
  test("bloo-classify-number-disconnected", () => {
    expect(classifyFailure(400, "number_disconnected")).toBe("blocked");
    expect(classifyFailure(400, "recipient_unreachable")).toBe("blocked");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
