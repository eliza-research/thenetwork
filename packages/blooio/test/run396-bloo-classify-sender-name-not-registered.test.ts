import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-sender-name-not-registered", () => {
  test("bloo-classify-sender-name-not-registered", () => {
    expect(classifyFailure(400, "sender_name_unregistered")).toBe("blocked");
    expect(classifyFailure(503, "alphanumeric_id_rejected")).toBe("blocked");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
