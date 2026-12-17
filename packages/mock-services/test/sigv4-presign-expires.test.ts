import { createHash, createHmac } from "node:crypto";
import { describe, expect, test } from "vitest";
import { verifySigV4 } from "../src/services/sigv4.ts";

const CREDS = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" };
const AMZ_DATE = "20261217T000000Z";
const ISSUED_MS = Date.UTC(2026, 11, 17);

function presignedUrl(expires: string | null): string {
  const params: Array<[string, string]> = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${CREDS.accessKeyId}/20261217/us-east-1/s3/aws4_request`],
    ["X-Amz-Date", AMZ_DATE],
    ...(expires === null ? [] : [["X-Amz-Expires", expires] as [string, string]]),
    ["X-Amz-SignedHeaders", "host"],
  ];
  const canonicalQuery = params
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&");
  const canonicalRequest = [
    "GET",
    "/bucket/key",
    canonicalQuery,
    "host:example.com\n",
    "host",
    "UNSIGNED-PAYLOAD",
  ].join("\n");
  const scope = "20261217/us-east-1/s3/aws4_request";
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    AMZ_DATE,
    scope,
    createHash("sha256").update(canonicalRequest).digest("hex"),
  ].join("\n");
  const signingKey = ["20261217", "us-east-1", "s3", "aws4_request"].reduce<Buffer | string>(
    (key, part) => createHmac("sha256", key).update(part).digest(),
    `AWS4${CREDS.secretAccessKey}`,
  );
  const signature = createHmac("sha256", signingKey).update(stringToSign).digest("hex");
  return `https://example.com/bucket/key?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

const verify = (expires: string | null, nowMs = ISSUED_MS + 1000) =>
  verifySigV4(new Request(presignedUrl(expires)), new Uint8Array(), CREDS, { service: "s3", nowMs });

describe("SigV4 presigned URL expiry", () => {
  test("a presign inside its lifetime verifies", () => {
    expect(verify("300").ok).toBe(true);
  });

  test("a presign without X-Amz-Expires does not verify forever", () => {
    expect(verify(null)).toEqual({ ok: false, reason: "malformed_auth" });
  });

  test("a fractional or over-seven-day lifetime is refused", () => {
    expect(verify("1.5")).toEqual({ ok: false, reason: "expired_presign" });
    expect(verify("604801")).toEqual({ ok: false, reason: "expired_presign" });
  });

  test("a presign past its lifetime is expired", () => {
    expect(verify("300", ISSUED_MS + 301_000)).toEqual({ ok: false, reason: "expired_presign" });
  });
});
