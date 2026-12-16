import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-opted-out-unsubscribed", () => {
  test("bloo-classify-opted-out-unsubscribed", () => {
    expect(classifyFailure(400, "recipient_opted_out")).toBe("blocked");
    expect(classifyFailure(503, "recipient_unsubscribed")).toBe("blocked");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
