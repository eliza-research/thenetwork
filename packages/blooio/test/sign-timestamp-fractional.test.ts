import { describe, expect, test } from "vitest";
import { signBlooioPayload, verifyBlooioSignature } from "../src/blooio/webhook.ts";

const NOW = 1_700_000_000;

describe("signBlooioPayload timestamp", () => {
  test("a fractional timestamp signs the whole second and verifies", () => {
    const header = signBlooioPayload("secret", "body", NOW + 0.5);
    expect(header.startsWith(`t=${NOW},v1=`)).toBe(true);
    expect(verifyBlooioSignature("secret", header, "body", NOW)).toEqual({ ok: true, timestamp: NOW });
  });

  test("a non-finite or negative timestamp is refused instead of signed", () => {
    expect(() => signBlooioPayload("secret", "body", Number.NaN)).toThrow();
    expect(() => signBlooioPayload("secret", "body", Number.POSITIVE_INFINITY)).toThrow();
    expect(() => signBlooioPayload("secret", "body", -1)).toThrow();
  });

  test("a whole-second timestamp signs and verifies as before", () => {
    const header = signBlooioPayload("secret", "body", NOW);
    expect(verifyBlooioSignature("secret", header, "body", NOW)).toEqual({ ok: true, timestamp: NOW });
  });
});
