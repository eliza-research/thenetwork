import { describe, expect, it } from "vitest";
import {
  DEFAULT_SURPLUS_BASE_URL,
  isBlockedLlmHost,
  parseSelfHostedAllowlist,
  resolveLlmBaseUrl,
} from "../src/llm.ts";

describe("Issue #1685: LLM SSRF allowlist hardening", () => {
  it("blocks cloud metadata, IPv4-mapped IPv6 metadata, trailing-dot FQDN, and HTTP non-loopback SSRF targets", () => {
    const blockedHosts = [
      "169.254.169.254",
      "169.254.169.254.",
      "169.254.169.254:80",
      "0.0.0.0",
      "100.100.100.200",
      "metadata.google.internal",
      "metadata.google.internal.",
      "metadata.goog",
      "instance-data",
      "[::]",
      "[fe80::1]",
      "[::ffff:169.254.169.254]",
      "[::ffff:a9fe:a9fe]",
      "[::ffff:0.0.0.0]",
      "[::ffff:0:1]",
      "[::169.254.169.254]",
      "[::a9fe:a9fe]",
      "[fd00:ec2::254]",
      "[0:0:0:0:0:ffff:a9fe:a9fe]",
      "[64:ff9b::a9fe:a9fe]",
      "[64:ff9b::169.254.169.254]",
      "[64:ff9b::1]",
      "[64:ff9b:1::a9fe:a9fe]",
      "[64:ff9b:1:a9fe:a900:fe00::]",
      "2852039166",
      "0xa9fea9fe",
      "0251.0376.0251.0376",
    ];

    for (const host of blockedHosts) {
      expect(isBlockedLlmHost(host)).toBe(true);
    }

    // Benign public IPv4 embedded in NAT64 prefixes should remain allowed
    expect(isBlockedLlmHost("[64:ff9b::8.8.8.8]")).toBe(false);
    expect(isBlockedLlmHost("[64:ff9b:1:808:800:800::]")).toBe(false);

    const poisonedAllowlist = [
      ...blockedHosts,
      "vllm.internal.example.com",
      "sglang.vpc.example.com:8443",
    ].join(",");

    const parsed = parseSelfHostedAllowlist(poisonedAllowlist);
    expect(parsed.has("vllm.internal.example.com")).toBe(true);
    expect(parsed.has("sglang.vpc.example.com:8443")).toBe(true);
    expect(parsed.size).toBe(2);

    const env = {
      NODE_ENV: "production",
      LLM_SELF_HOSTED_ALLOWLIST: poisonedAllowlist,
    };

    // Allowlisted HTTPS endpoints route cleanly
    expect(
      resolveLlmBaseUrl("https://vllm.internal.example.com/v1", DEFAULT_SURPLUS_BASE_URL, env),
    ).toBe("https://vllm.internal.example.com/v1");
    expect(
      resolveLlmBaseUrl("https://sglang.vpc.example.com:8443/v1", DEFAULT_SURPLUS_BASE_URL, env),
    ).toBe("https://sglang.vpc.example.com:8443/v1");

    // HTTP non-loopback rejected even when host is allowlisted
    expect(
      resolveLlmBaseUrl("http://vllm.internal.example.com/v1", DEFAULT_SURPLUS_BASE_URL, env),
    ).toBe(DEFAULT_SURPLUS_BASE_URL);

    // SSRF metadata & IPv4-mapped IPv6 targets fall back to safe default URL
    for (const badUrl of [
      "https://169.254.169.254/latest/meta-data",
      "https://169.254.169.254./latest/meta-data",
      "https://metadata.google.internal/computeMetadata/v1",
      "https://[::ffff:169.254.169.254]/v1",
      "https://[::ffff:a9fe:a9fe]/v1",
      "https://[fd00:ec2::254]/v1",
      "https://[::169.254.169.254]/v1",
      "https://[::ffff:0:1]/v1",
      "https://[64:ff9b::a9fe:a9fe]/v1",
      "https://[64:ff9b:1::a9fe:a9fe]/v1",
      "https://2852039166/v1",
      "https://0xa9fea9fe/v1",
      "https://100.100.100.200/latest",
      "https://evil.unallowlisted.example.com/v1",
    ]) {
      expect(resolveLlmBaseUrl(badUrl, DEFAULT_SURPLUS_BASE_URL, env)).toBe(DEFAULT_SURPLUS_BASE_URL);
    }

    // Loopback blocked in production even if listed in LLM_SELF_HOSTED_ALLOWLIST
    expect(
      resolveLlmBaseUrl("https://127.0.0.1/v1", DEFAULT_SURPLUS_BASE_URL, {
        NODE_ENV: "production",
        LLM_SELF_HOSTED_ALLOWLIST: "127.0.0.1",
      }),
    ).toBe(DEFAULT_SURPLUS_BASE_URL);

    // Loopback Digital Twin allowed in test env
    expect(
      resolveLlmBaseUrl("http://127.0.0.1:4999/llm/surplus/v1", DEFAULT_SURPLUS_BASE_URL, {
        NODE_ENV: "test",
      }),
    ).toBe("http://127.0.0.1:4999/llm/surplus/v1");
  });
});
