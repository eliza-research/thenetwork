import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifySigV4 } from "../src/services/sigv4.ts";

const credentials = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret" };
const encode = (s: string) =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** A correctly signed presigned URL whose X-Amz-Date is `amzDate`. */
function presigned(amzDate: string, expiresSec: number): string {
  const date = amzDate.slice(0, 8);
  const scope = `${date}/auto/s3/aws4_request`;
  const params: Array<[string, string]> = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${credentials.accessKeyId}/${scope}`],
    ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", String(expiresSec)],
    ["X-Amz-SignedHeaders", "host"],
  ];
  const canonicalQuery = params.map(([k, v]) => `${encode(k)}=${encode(v)}`).join("&");
  const canonicalRequest = [
    "GET",
    "/bucket/key",
    canonicalQuery,
    "host:example.com\n",
    "host",
    "UNSIGNED-PAYLOAD",
  ].join("\n");
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    createHash("sha256").update(canonicalRequest).digest("hex"),
  ].join("\n");
  const signingKey = [date, "auto", "s3", "aws4_request"].reduce<Buffer | string>(
    (key, part) => createHmac("sha256", key).update(part).digest(),
    `AWS4${credentials.secretAccessKey}`,
  );
  const signature = createHmac("sha256", signingKey).update(stringToSign).digest("hex");
  return `https://example.com/bucket/key?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

const verify = (url: string, nowMs: number) =>
  verifySigV4(new Request(url), new Uint8Array(), credentials, { region: "auto", nowMs });

describe("SigV4 presigned validity window", () => {
  const nowMs = Date.UTC(2026, 11, 18);

  it("a presigned URL dated tomorrow does not verify today", () => {
    expect(verify(presigned("20261219T000000Z", 3600), nowMs)).toEqual({
      ok: false,
      reason: "expired_presign",
    });
  });

  it("a presigned URL with an impossible calendar date does not verify", () => {
    expect(verify(presigned("20261318T000000Z", 3600), nowMs)).toEqual({
      ok: false,
      reason: "expired_presign",
    });
  });

  it("a presigned URL inside its window still verifies", () => {
    expect(verify(presigned("20261217T230000Z", 7200), nowMs).ok).toBe(true);
    expect(verify(presigned("20261218T000000Z", 3600), nowMs).ok).toBe(true);
  });
});
