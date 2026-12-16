import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-sender-id-rejected-originator", () => {
  test("bloo-classify-sender-id-rejected-originator", () => {
    expect(classifyFailure(400, "sender_id_rejected")).toBe("blocked");
    expect(classifyFailure(503, "originator_not_allowed")).toBe("blocked");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
