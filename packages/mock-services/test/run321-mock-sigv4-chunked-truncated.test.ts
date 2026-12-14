import { describe, expect, test } from "vitest";
import { decodeAwsChunkedIfNeeded } from "../src/services/sigv4.ts";

describe("mock-sigv4-chunked-truncated", () => {
  test("mock-sigv4-chunked-truncated", () => {
    const req = new Request("http://mock.local/bucket/key", { headers: { "x-amz-content-sha256": "STREAMING-AWS4-HMAC-SHA256-PAYLOAD", "x-amz-decoded-content-length": "5" } });
    const truncated = new TextEncoder().encode("5\r\nabc");
    expect(decodeAwsChunkedIfNeeded(req, truncated)).toEqual(truncated);
    const whole = new TextEncoder().encode("3\r\nabc\r\n0\r\n\r\n");
    expect(new TextDecoder().decode(decodeAwsChunkedIfNeeded(req, whole))).toBe("abc");
  });
});
