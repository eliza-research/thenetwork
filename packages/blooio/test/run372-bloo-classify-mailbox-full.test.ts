import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-mailbox-full", () => {
  test("bloo-classify-mailbox-full", () => {
    expect(classifyFailure(400, "mailbox_full")).toBe("retryable");
    expect(classifyFailure(400, "inbox_full")).toBe("retryable");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
