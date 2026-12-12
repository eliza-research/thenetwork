import { createHash, createHmac } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SimClock } from "@thenetwork/core";
import { registerS3Bucket, startMockServices, type MockServicesServer } from "../src/index.ts";

const ACCESS_KEY_ID = "sigv4-test-key";
const SECRET_ACCESS_KEY = "sigv4-test-secret-access-key-00000001";
const REGION = "auto";
const SERVICE = "s3";
const BUCKET = "sigv4-bucket";
const KEY = "scope-date.txt";
const BODY = "scope-date-body";
const START_MS = Date.UTC(2026, 10, 1, 14, 0, 0);
const MATCHING_DATE = "20261101";
const MATCHING_AMZ_DATE = "20261101T140000Z";
const OTHER_DATE = "20261210";

function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function signingKey(secret: string, date: string): Buffer {
  let key: Buffer | string = `AWS4${secret}`;
  for (const part of [date, REGION, SERVICE, "aws4_request"]) {
    key = createHmac("sha256", key).update(part).digest();
  }
  return key as Buffer;
}

function rfc3986Encode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

describe("sigv4 credential scope date must match the request date", () => {
  let mock: MockServicesServer;
  let host: string;

  beforeAll(async () => {
    mock = await startMockServices({
      port: 0,
      clock: new SimClock(START_MS),
      seed: 42,
    });
    host = new URL(mock.url).host;
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ seed: 42, startMs: START_MS }),
    });
    registerS3Bucket(mock.registry.session("default"), {
      bucket: BUCKET,
      accessKeyId: ACCESS_KEY_ID,
      secretAccessKey: SECRET_ACCESS_KEY,
    });
    const put = await fetch(`${mock.url}/s3/${BUCKET}/${KEY}`, {
      method: "PUT",
      headers: headerAuth({
        method: "PUT",
        path: `/s3/${BUCKET}/${KEY}`,
        body: BODY,
        scopeDate: MATCHING_DATE,
        amzDate: MATCHING_AMZ_DATE,
      }),
      body: BODY,
    });
    expect(put.status).toBe(200);
  });

  function headerAuth(opts: {
    method: string;
    path: string;
    body: string;
    scopeDate: string;
    amzDate: string;
  }): Record<string, string> {
    const payloadHash = sha256Hex(opts.body);
    const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
    const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${opts.amzDate}\n`;
    const canonicalRequest = [opts.method, opts.path, "", canonicalHeaders, signedHeaders, payloadHash].join("\n");
    const scope = `${opts.scopeDate}/${REGION}/${SERVICE}/aws4_request`;
    const stringToSign = ["AWS4-HMAC-SHA256", opts.amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
    const signature = createHmac("sha256", signingKey(SECRET_ACCESS_KEY, opts.scopeDate))
      .update(stringToSign)
      .digest("hex");
    return {
      authorization: `AWS4-HMAC-SHA256 Credential=${ACCESS_KEY_ID}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": opts.amzDate,
    };
  }

  function presignedUrl(opts: { scopeDate: string; amzDate: string; expires: number }): string {
    const params = new URLSearchParams({
      "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
      "X-Amz-Credential": `${ACCESS_KEY_ID}/${opts.scopeDate}/${REGION}/${SERVICE}/aws4_request`,
      "X-Amz-Date": opts.amzDate,
      "X-Amz-Expires": String(opts.expires),
      "X-Amz-SignedHeaders": "host",
    });
    const canonicalQuery = [...params.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .map(([k, v]) => `${rfc3986Encode(k)}=${rfc3986Encode(v)}`)
      .join("&");
    const canonicalHeaders = `host:${host}\n`;
    const canonicalRequest = ["GET", `/s3/${BUCKET}/${KEY}`, canonicalQuery, canonicalHeaders, "host", "UNSIGNED-PAYLOAD"].join(
      "\n",
    );
    const scope = `${opts.scopeDate}/${REGION}/${SERVICE}/aws4_request`;
    const stringToSign = ["AWS4-HMAC-SHA256", opts.amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
    const signature = createHmac("sha256", signingKey(SECRET_ACCESS_KEY, opts.scopeDate))
      .update(stringToSign)
      .digest("hex");
    params.set("X-Amz-Signature", signature);
    return `${mock.url}/s3/${BUCKET}/${KEY}?${params.toString()}`;
  }

  it("accepts a header-signed GET when the scope date matches the request date", async () => {
    const res = await fetch(`${mock.url}/s3/${BUCKET}/${KEY}`, {
      headers: headerAuth({
        method: "GET",
        path: `/s3/${BUCKET}/${KEY}`,
        body: "",
        scopeDate: MATCHING_DATE,
        amzDate: MATCHING_AMZ_DATE,
      }),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(BODY);
  });

  it("rejects a header-signed GET when the scope date differs from the request date", async () => {
    const res = await fetch(`${mock.url}/s3/${BUCKET}/${KEY}`, {
      headers: headerAuth({
        method: "GET",
        path: `/s3/${BUCKET}/${KEY}`,
        body: "",
        scopeDate: OTHER_DATE,
        amzDate: MATCHING_AMZ_DATE,
      }),
    });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("SignatureDoesNotMatch");
  });

  it("accepts a presigned GET when the scope date matches the request date", async () => {
    const res = await fetch(
      presignedUrl({ scopeDate: MATCHING_DATE, amzDate: MATCHING_AMZ_DATE, expires: 3600 }),
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(BODY);
  });

  it("rejects a presigned GET when the scope date differs from the request date", async () => {
    const res = await fetch(
      presignedUrl({ scopeDate: OTHER_DATE, amzDate: MATCHING_AMZ_DATE, expires: 3600 }),
    );
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("SignatureDoesNotMatch");
  });
});
