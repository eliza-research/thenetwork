import { describe, expect, test } from "vitest";
import { parseCreateOutreach, validatePublicHttpsUrl } from "../src/validation.ts";

describe("validatePublicHttpsUrl SSRF hardening", () => {
  test.each([
    "https://localhost./secret",
    "https://sub.localhost./secret",
    "https://metadata.google.internal./computeMetadata/v1/",
    "https://service.local./admin",
    "https://intranet./",
    "https://[::127.0.0.1]/",
    "https://[::169.254.169.254]/latest/meta-data/",
    "https://[64:ff9b::169.254.169.254]/",
    "https://[64:ff9b:1::127.0.0.1]/",
    "https://[64:ff9b:1::a9fe:a9fe]/latest/meta-data/",
    "https://[::ffff:0:7f00:1]/",
    "https://[2002:7f00:1::1]/",
    "https://[2001::1]/",
    "https://[fec0::1]/",
    "https://[100::1]/",
    "https://[fc00::1]/",
    "https://[fe80::1]/",
    "https://[ff02::1]/",
    "https://192.0.0.1/",
    "https://192.0.2.1/",
    "https://198.18.0.1/",
    "https://198.51.100.1/",
    "https://203.0.113.1/",
    "https://240.0.0.1/",
    "https://[2001:db8::1]/",
    "https://[2001:2::1]/",
    "https://[3fff::1]/",
    "https://[5f00::1]/",
    "https://foo.invalid/",
    "https://foo.test/",
    "https://foo.example/",
    "https://foo.onion/",
    "https://foo.alt/",
    "https://foo.home.arpa/",
  ])("rejects SSRF bypass URL %s", (url) => {
    expect(() => validatePublicHttpsUrl(url, "url")).toThrow(/cannot target localhost or private/);
  });

  test("accepts valid public HTTPS URLs including public IPv6 literals", () => {
    expect(validatePublicHttpsUrl("https://example.com/video", "url")).toBe(
      "https://example.com/video",
    );
    expect(validatePublicHttpsUrl("https://[2606:2800:220:1:248:1893:25c8:1946]/", "url")).toBe(
      "https://[2606:2800:220:1:248:1893:25c8:1946]/",
    );
  });
});

describe("parseCreateOutreach Craigslist zero-outbound enforcement", () => {
  const baseBody = {
    campaignId: "camp-1",
    agentId: "agent-1",
    humanId: "human-1",
    channel: "craigslist",
    bodyText: "Following up on your NYC post.",
  };

  test("rejects outbound Craigslist outreach with 403 CRAIGSLIST_OUTBOUND_FORBIDDEN", () => {
    expect(() => parseCreateOutreach(baseBody)).toThrow(
      expect.objectContaining({ status: 403, code: "CRAIGSLIST_OUTBOUND_FORBIDDEN" }),
    );
    expect(() => parseCreateOutreach({ ...baseBody, direction: "outbound" })).toThrow(
      expect.objectContaining({ status: 403, code: "CRAIGSLIST_OUTBOUND_FORBIDDEN" }),
    );
  });

  test("allows explicit inbound Craigslist records", () => {
    const parsed = parseCreateOutreach({ ...baseBody, direction: "inbound" });
    expect(parsed.channel).toBe("craigslist");
    expect(parsed.direction).toBe("inbound");
  });
});
