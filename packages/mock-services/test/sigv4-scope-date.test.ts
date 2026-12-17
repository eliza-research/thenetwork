import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifySigV4 } from "../src/services/sigv4.ts";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const hmac = (key: Buffer | string, s: string) => createHmac("sha256", key).update(s).digest();

function signedRequest(scopeDate: string, amzDate: string): Request {
  const payload = sha256("");
  const canonical = [
    "GET", "/bucket/key", "",
    `host:example.com\nx-amz-content-sha256:${payload}\nx-amz-date:${amzDate}\n`,
    "host;x-amz-content-sha256;x-amz-date", payload,
  ].join("\n");
  const scope = `${scopeDate}/auto/s3/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonical)].join("\n");
  let key: Buffer | string = "AWS4secret";
  for (const part of [scopeDate, "auto", "s3", "aws4_request"]) key = hmac(key, part);
  const signature = createHmac("sha256", key).update(stringToSign).digest("hex");
  return new Request("https://example.com/bucket/key", {
    headers: {
      host: "example.com",
      "x-amz-date": amzDate,
      "x-amz-content-sha256": payload,
      authorization: `AWS4-HMAC-SHA256 Credential=AKID/${scope}, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=${signature}`,
    },
  });
}

const creds = { accessKeyId: "AKID", secretAccessKey: "secret" };
const opts = { service: "s3", region: "auto", nowMs: Date.UTC(2026, 11, 17, 12) };

describe("verifySigV4 credential scope date", () => {
  it("accepts a scope date that is the x-amz-date day", () => {
    const req = signedRequest("20261217", "20261217T120000Z");
    expect(verifySigV4(req, new Uint8Array(0), creds, opts).ok).toBe(true);
  });

  it("refuses a scope date that is not the x-amz-date day", () => {
    const req = signedRequest("20260101", "20261217T120000Z");
    expect(verifySigV4(req, new Uint8Array(0), creds, opts)).toEqual({ ok: false, reason: "malformed_auth" });
  });

  it("refuses an x-amz-date that is not a real calendar date", () => {
    const req = signedRequest("20260230", "20260230T120000Z");
    expect(verifySigV4(req, new Uint8Array(0), creds, opts)).toEqual({ ok: false, reason: "malformed_auth" });
  });
});
