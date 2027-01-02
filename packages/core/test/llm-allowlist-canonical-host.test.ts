import { describe, expect, it } from "vitest";
import { parseSelfHostedAllowlist, resolveLlmBaseUrl } from "../src/llm.ts";

describe("self-hosted LLM allowlist host canonicalization", () => {
  it("matches an expanded IPv6 allowlist entry against the canonical base URL host", () => {
    const env = {
      PLATFORM_ENV: "production",
      LLM_SELF_HOSTED_ALLOWLIST: "[2606:4700:4700:0:0:0:0:1111]:8443",
    };
    expect(resolveLlmBaseUrl("https://[2606:4700:4700::1111]:8443/v1", "", env)).toBe(
      "https://[2606:4700:4700::1111]:8443/v1",
    );
    // The pinned port still pins: a different port stays refused.
    expect(resolveLlmBaseUrl("https://[2606:4700:4700::1111]:9443/v1", "", env)).toBe("");
  });

  it("matches an internationalized allowlist entry against the punycode base URL host", () => {
    const env = { PLATFORM_ENV: "production", LLM_SELF_HOSTED_ALLOWLIST: "vllm.münchen.example" };
    expect(resolveLlmBaseUrl("https://vllm.xn--mnchen-3ya.example/v1", "", env)).toBe(
      "https://vllm.xn--mnchen-3ya.example/v1",
    );
  });

  it("still drops metadata and wildcard entries", () => {
    expect(parseSelfHostedAllowlist("0xa9.254.169.254, *.evil.example, [fd00:ec2::254]")).toEqual(new Set());
  });
});
