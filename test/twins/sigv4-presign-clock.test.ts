import { describe, expect, test } from "vitest";
import { createPresignedSigV4Url, verifySigV4 } from "./sigv4.ts";

const credentials = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret" };
const issuedMs = Date.UTC(2026, 0, 1, 0, 0, 0);

function presigned(): string {
  return createPresignedSigV4Url({
    url: "https://bucket.example.test/key",
    credentials,
    nowMs: issuedMs,
    expiresSec: 300,
  });
}

describe("twins SigV4 presign expiry", () => {
  test("a valid presign verifies inside its window", () => {
    const req = new Request(presigned());
    expect(verifySigV4(req, new Uint8Array(), credentials, { nowMs: issuedMs + 60_000 }).ok).toBe(true);
  });

  test("a non-finite clock does not read a presign as unexpired", () => {
    for (const nowMs of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const req = new Request(presigned());
      expect(verifySigV4(req, new Uint8Array(), credentials, { nowMs })).toEqual({
        ok: false,
        reason: "expired_presign",
      });
    }
  });

  test("an impossible X-Amz-Date does not roll over into a later expiry window", () => {
    const url = new URL(presigned());
    url.searchParams.set("X-Amz-Date", "20260230T000000Z");
    // Before the rolled-over date (2 Mar) the old parse read this as unexpired
    // and only the signature failed; the expiry check must refuse it first.
    const req = new Request(url);
    expect(verifySigV4(req, new Uint8Array(), credentials, { nowMs: Date.UTC(2026, 2, 1) })).toEqual({
      ok: false,
      reason: "expired_presign",
    });
  });

  test("a fractional or over-long X-Amz-Expires is refused", () => {
    for (const expires of ["300.5", "604801", "1e9", ""]) {
      const url = new URL(presigned());
      url.searchParams.set("X-Amz-Expires", expires);
      const req = new Request(url);
      expect(verifySigV4(req, new Uint8Array(), credentials, { nowMs: issuedMs + 60_000 })).toEqual({
        ok: false,
        reason: "expired_presign",
      });
    }
  });
});
