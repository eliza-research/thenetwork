import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-media-download-fetch-failed", () => {
  test("bloo-classify-media-download-fetch-failed", () => {
    expect(classifyFailure(400, "media_download_failed")).toBe("retryable");
    expect(classifyFailure(503, "media_fetch_failed")).toBe("retryable");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
