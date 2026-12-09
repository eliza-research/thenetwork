import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifySigV4 } from "../src/services/sigv4.ts";

const creds = { accessKeyId: "mock-access", secretAccessKey: "mock-secret" };
const issuedMs = Date.UTC(2026, 10, 1, 14, 0, 0);

function presignedUrl(expires: string | null): string {
  const params = new URLSearchParams({
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": "mock-access/20261101/auto/s3/aws4_request",
    "X-Amz-Date": "20261101T140000Z",
    "X-Amz-SignedHeaders": "host",
  });
  if (expires !== null) params.set("X-Amz-Expires", expires);
  const canonicalQuery = [...params.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&");
  const canonicalRequest = [
    "GET",
    "/s3/photos-bucket/cat.jpg",
    canonicalQuery,
    "host:example.test\n",
    "host",
    "UNSIGNED-PAYLOAD",
  ].join("\n");
  const scope = "20261101/auto/s3/aws4_request";
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    "20261101T140000Z",
    scope,
    createHash("sha256").update(canonicalRequest).digest("hex"),
  ].join("\n");
  const signingKey = ["20261101", "auto", "s3", "aws4_request"].reduce<Buffer | string>(
    (key, part) => createHmac("sha256", key).update(part).digest(),
    `AWS4${creds.secretAccessKey}`,
  );
  const signature = createHmac("sha256", signingKey).update(stringToSign).digest("hex");
  params.set("X-Amz-Signature", signature);
  return `http://example.test/s3/photos-bucket/cat.jpg?${params.toString()}`;
}

function verify(expires: string | null, nowMs: number) {
  return verifySigV4(new Request(presignedUrl(expires)), new Uint8Array(0), creds, {
    service: "s3",
    nowMs,
  });
}

describe("sigv4 presigned url expiry", () => {
  it("rejects a presigned url without X-Amz-Expires instead of accepting it forever", () => {
    const result = verify(null, issuedMs + 365 * 24 * 3600 * 1000);
    expect(result.ok).toBe(false);
  });

  it("rejects an X-Amz-Expires beyond the seven-day SigV4 maximum", () => {
    const result = verify("999999999", issuedMs + 30 * 24 * 3600 * 1000);
    expect(result.ok).toBe(false);
  });

  it("rejects X-Amz-Expires=0 even at the exact issue instant", () => {
    expect(verify("0", issuedMs)).toEqual({ ok: false, reason: "malformed_auth" });
  });

  it("accepts the valid X-Amz-Expires bounds 1 and 604800", () => {
    expect(verify("1", issuedMs).ok).toBe(true);
    expect(verify("604800", issuedMs).ok).toBe(true);
    expect(verify("604801", issuedMs).ok).toBe(false);
  });

  it("still accepts an unexpired presigned url and rejects an expired one", () => {
    expect(verify("3600", issuedMs + 60_000).ok).toBe(true);
    const expired = verify("3600", issuedMs + 3601_000);
    expect(expired).toEqual({ ok: false, reason: "expired_presign" });
  });
});
