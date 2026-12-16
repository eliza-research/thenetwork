import { createHash, createHmac } from "node:crypto";
import { describe, expect, test } from "vitest";
import { verifySigV4 } from "../src/services/sigv4.ts";

const creds = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" };
const amzDate = "20261217T040000Z";
const date = "20261217";
const emptyHash = createHash("sha256").update("").digest("hex");

function signature(canonicalRequest: string): string {
  const scope = `${date}/auto/s3/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, createHash("sha256").update(canonicalRequest).digest("hex")].join("\n");
  const key = [date, "auto", "s3", "aws4_request"].reduce<Buffer | string>(
    (k, part) => createHmac("sha256", k).update(part).digest(),
    `AWS4${creds.secretAccessKey}`,
  );
  return createHmac("sha256", key).update(stringToSign).digest("hex");
}

/** A header-signed GET whose signature is correct for exactly the SignedHeaders list given. */
function headerSigned(signedHeaders: string): Request {
  const values: Record<string, string> = {
    host: "bucket.example.com",
    "x-amz-content-sha256": emptyHash,
    "x-amz-date": amzDate,
  };
  const canonicalHeaders = signedHeaders.split(";").filter(Boolean).map(name => `${name}:${values[name] ?? ""}\n`).join("");
  const canonicalRequest = ["GET", "/key", "", canonicalHeaders, signedHeaders, emptyHash].join("\n");
  return new Request("https://bucket.example.com/key", {
    headers: {
      host: values.host!,
      "x-amz-content-sha256": emptyHash,
      "x-amz-date": amzDate,
      authorization:
        `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${date}/auto/s3/aws4_request, ` +
        `SignedHeaders=${signedHeaders}, Signature=${signature(canonicalRequest)}`,
    },
  });
}

/** A query-presigned GET whose signature is correct for exactly the SignedHeaders list given. */
function querySigned(signedHeaders: string): Request {
  const params = new URLSearchParams({
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${creds.accessKeyId}/${date}/auto/s3/aws4_request`,
    "X-Amz-Date": amzDate,
    "X-Amz-Expires": "300",
    "X-Amz-SignedHeaders": signedHeaders,
  });
  const canonicalQuery = [...params.entries()]
    .map(([k, v]) => [encodeURIComponent(k), encodeURIComponent(v)] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  const canonicalHeaders = signedHeaders.split(";").filter(Boolean)
    .map(name => `${name}:${name === "host" ? "bucket.example.com" : ""}\n`).join("");
  const canonicalRequest = ["GET", "/key", canonicalQuery, canonicalHeaders, signedHeaders, "UNSIGNED-PAYLOAD"].join("\n");
  params.set("X-Amz-Signature", signature(canonicalRequest));
  return new Request(`https://bucket.example.com/key?${params}`);
}

describe("verifySigV4 SignedHeaders", () => {
  test("a sorted list including host verifies, header and query", () => {
    expect(verifySigV4(headerSigned("host;x-amz-content-sha256;x-amz-date"), new Uint8Array(), creds, { service: "s3" }))
      .toMatchObject({ ok: true, mode: "header" });
    expect(verifySigV4(querySigned("host"), new Uint8Array(), creds, { service: "s3" }))
      .toMatchObject({ ok: true, mode: "query" });
  });

  test("a list that omits host is malformed even when the signature matches it", () => {
    expect(verifySigV4(headerSigned("x-amz-content-sha256;x-amz-date"), new Uint8Array(), creds, { service: "s3" }))
      .toEqual({ ok: false, reason: "malformed_auth" });
    expect(verifySigV4(querySigned("x-amz-date"), new Uint8Array(), creds, { service: "s3" }))
      .toEqual({ ok: false, reason: "malformed_auth" });
  });

  test("an unsorted, duplicated, or empty-segment list is malformed", () => {
    for (const signedHeaders of ["x-amz-date;host", "host;host", "host;;x-amz-date", "host;"]) {
      expect(verifySigV4(headerSigned(signedHeaders), new Uint8Array(), creds, { service: "s3" }), signedHeaders)
        .toEqual({ ok: false, reason: "malformed_auth" });
      expect(verifySigV4(querySigned(signedHeaders), new Uint8Array(), creds, { service: "s3" }), signedHeaders)
        .toEqual({ ok: false, reason: "malformed_auth" });
    }
  });
});
