import { describe, expect, test } from "vitest";
import { signBlooioPayload, verifyBlooioSignature } from "../src/blooio/webhook.ts";

describe("signBlooioPayload timestamp canonicalisation", () => {
  test("a fractional timestamp signs a header the verifier accepts", () => {
    const header = signBlooioPayload("s3cret", "{\"id\":1}", 1_760_000_000.9);
    expect(header.startsWith("t=1760000000,")).toBe(true);
    expect(verifyBlooioSignature("s3cret", header, "{\"id\":1}", 1_760_000_000)).toEqual({ ok: true, timestamp: 1_760_000_000 });
  });

  test("a negative or non-finite timestamp is refused at sign time", () => {
    expect(() => signBlooioPayload("s3cret", "{}", -1)).toThrow(RangeError);
    expect(() => signBlooioPayload("s3cret", "{}", Number.NaN)).toThrow(RangeError);
  });
});
