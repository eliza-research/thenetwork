import { createHash, createHmac } from "node:crypto";
import { describe, expect, test } from "vitest";
import { verifySigV4 } from "../src/services/sigv4.ts";

const creds = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "test-secret" };
const EMPTY_SHA256 = createHash("sha256").update("").digest("hex");

function signedHeaderRequest(scopeDate: string, amzDate: string): Request {
  const canonicalRequest = [
    "GET",
    "/bucket/key",
    "",
    `host:localhost\nx-amz-content-sha256:${EMPTY_SHA256}\nx-amz-date:${amzDate}\n`,
    "host;x-amz-content-sha256;x-amz-date",
    EMPTY_SHA256,
  ].join("\n");
  const scope = `${scopeDate}/auto/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    createHash("sha256").update(canonicalRequest).digest("hex"),
  ].join("\n");
  const signingKey = [scopeDate, "auto", "s3", "aws4_request"].reduce<Buffer | string>(
    (key, part) => createHmac("sha256", key).update(part).digest(),
    `AWS4${creds.secretAccessKey}`,
  );
  const signature = createHmac("sha256", signingKey).update(stringToSign).digest("hex");
  return new Request("http://localhost/bucket/key", {
    headers: {
      authorization:
        `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scope}, ` +
        `SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=${signature}`,
      "x-amz-content-sha256": EMPTY_SHA256,
      "x-amz-date": amzDate,
    },
  });
}

describe("SigV4 credential-scope date", () => {
  test("accepts a header signature whose scope date is the x-amz-date day", () => {
    const req = signedHeaderRequest("20261214", "20261214T010203Z");
    expect(verifySigV4(req, new Uint8Array(0), creds, { service: "s3" }).ok).toBe(true);
  });

  test("refuses a header signature whose scope date differs from x-amz-date", () => {
    // Correctly signed for its own canonical request and string-to-sign, so
    // only the scope-date/x-amz-date disagreement can refuse it.
    const req = signedHeaderRequest("20200101", "20261214T010203Z");
    expect(verifySigV4(req, new Uint8Array(0), creds, { service: "s3" }))
      .toEqual({ ok: false, reason: "malformed_auth" });
  });

  test("refuses an x-amz-date that is not a real calendar time", () => {
    const req = signedHeaderRequest("20261340", "20261340T999999Z");
    expect(verifySigV4(req, new Uint8Array(0), creds, { service: "s3" }))
      .toEqual({ ok: false, reason: "malformed_auth" });
  });
});
