import { describe, expect, test } from "vitest";
import {
  bridgeCanonicalContact,
  bridgeContactDigest,
  GTM_BRIDGE_HEADERS,
  hasValidGtmSecret,
  signGtmBridgeHeaders,
  verifyGtmBridgeAuth,
} from "../src/svc/gtm-bridge.ts";

describe("core/svc/gtm-bridge contract hardening", () => {
  test("hasValidGtmSecret rejects whitespace-only or multiline secrets and bridgeContactDigest fails closed on blank hmacKey", () => {
    expect(hasValidGtmSecret(" ".repeat(40))).toBe(false);
    expect(hasValidGtmSecret(`${"a".repeat(32)}\n`)).toBe(false);
    expect(hasValidGtmSecret("a".repeat(32))).toBe(true);

    expect(bridgeContactDigest("email", "alice@example.com", "   ")).toBeUndefined();
    expect(bridgeContactDigest("email", "alice@example.com", "short")).toBeUndefined();
    expect(bridgeContactDigest("email", "alice@example.com")?.digestScheme).toBe("sha256");
  });

  test("bridgeCanonicalContact rejects malformed email domains and non-phone text containing digits", () => {
    expect(bridgeCanonicalContact("email", "alice@..com")).toBeUndefined();
    expect(bridgeCanonicalContact("email", "alice@.gmail.com")).toBeUndefined();
    expect(bridgeCanonicalContact("email", "alice@-example.com")).toBeUndefined();
    expect(bridgeCanonicalContact("phone", "order 1234567890 confirmed")).toBeUndefined();
    expect(bridgeCanonicalContact("phone", "+1 (212) 555-0199")).toBe("phone:12125550199");
  });

  test("signGtmBridgeHeaders and verifyGtmBridgeAuth reject whitespace ids, multiline method/path, and non-integer timestamps", () => {
    const secret = "gtm-bridge-test-secret-0123456789abcdef0123456789";
    expect(() =>
      signGtmBridgeHeaders(secret, { method: "GET", path: "/internal/gtm/telemetry", id: "   ", body: "", nowS: 1_700_000_000 }),
    ).toThrow();
    expect(() =>
      signGtmBridgeHeaders(secret, { method: "GET\nPOST", path: "/internal/gtm/telemetry", id: "req-1", body: "", nowS: 1_700_000_000 }),
    ).toThrow();
    expect(() =>
      signGtmBridgeHeaders(secret, { method: "GET", path: "/internal/gtm/telemetry", id: "req-1", body: "", nowS: Number.NaN }),
    ).toThrow(RangeError);

    expect(
      verifyGtmBridgeAuth(secret, {
        method: "GET",
        path: "/internal/gtm/telemetry",
        headers: new Headers({
          [GTM_BRIDGE_HEADERS.ts]: "1700000000",
          [GTM_BRIDGE_HEADERS.id]: "   ",
          [GTM_BRIDGE_HEADERS.sig]: "a".repeat(64),
        }),
        body: "",
        nowS: 1_700_000_000,
      }),
    ).toEqual({ ok: false, reason: "missing" });
  });
});
