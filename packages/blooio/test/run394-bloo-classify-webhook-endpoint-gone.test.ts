import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-webhook-endpoint-gone", () => {
  test("bloo-classify-webhook-endpoint-gone", () => {
    expect(classifyFailure(400, "webhook_endpoint_gone")).toBe("blocked");
    expect(classifyFailure(503, "callback_url_invalid")).toBe("blocked");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
