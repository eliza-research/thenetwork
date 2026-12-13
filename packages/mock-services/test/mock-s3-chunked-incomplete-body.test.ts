import { describe, expect, test } from "vitest";
import { decodeAwsChunkedIfNeeded } from "../src/services/sigv4.ts";

function chunkedRequest(decodedLength: number): Request {
  return new Request("http://localhost/bucket/key", {
    method: "PUT",
    headers: {
      "x-amz-content-sha256": "STREAMING-AWS4-HMAC-SHA256-PAYLOAD",
      "x-amz-decoded-content-length": String(decodedLength),
    },
  });
}

const enc = new TextEncoder();

describe("decodeAwsChunkedIfNeeded", () => {
  test("decodes a complete aws-chunked body", () => {
    const raw = enc.encode("5;chunk-signature=abc\r\nhello\r\n0;chunk-signature=def\r\n\r\n");
    const decoded = decodeAwsChunkedIfNeeded(chunkedRequest(5), raw);
    expect(decoded && new TextDecoder().decode(decoded)).toBe("hello");
  });

  test("refuses a chunk whose data is truncated", () => {
    const raw = enc.encode("5;chunk-signature=abc\r\nhel");
    expect(decodeAwsChunkedIfNeeded(chunkedRequest(5), raw)).toBeNull();
  });

  test("refuses a malformed chunk size", () => {
    const raw = enc.encode("zz;chunk-signature=abc\r\nhello\r\n0\r\n\r\n");
    expect(decodeAwsChunkedIfNeeded(chunkedRequest(5), raw)).toBeNull();
  });

  test("refuses a body with no terminating zero chunk", () => {
    const raw = enc.encode("5;chunk-signature=abc\r\nhello\r\n");
    expect(decodeAwsChunkedIfNeeded(chunkedRequest(5), raw)).toBeNull();
  });
});
