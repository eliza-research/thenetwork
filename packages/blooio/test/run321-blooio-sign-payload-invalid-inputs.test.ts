import { describe, expect, test } from "vitest";
import { signBlooioPayload, verifyBlooioSignature } from "../src/blooio/webhook.ts";

describe("blooio-sign-payload-invalid-inputs", () => {
  test("blooio-sign-payload-invalid-inputs", () => {
    expect(() => signBlooioPayload("", "{}", 1700000000)).toThrow();
    expect(() => signBlooioPayload("s3cret", "{}", 1700000000.5)).toThrow();
    const header = signBlooioPayload("s3cret", "{}", 1700000000);
    expect(verifyBlooioSignature("s3cret", header, "{}", 1700000000).ok).toBe(true);
  });
});
