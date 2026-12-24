import { afterEach, describe, expect, test } from "vitest";
import {
  dnsStageSlug,
  resolveCommitSha,
  resolveStateBackendConfig,
  resolveVerifySiteUrl,
} from "./alchemy-sites.ts";

describe("alchemy-sites hardening", () => {
  const prevBuildId = process.env.BUILD_ID;
  const prevGithubSha = process.env.GITHUB_SHA;

  afterEach(() => {
    if (prevBuildId === undefined) delete process.env.BUILD_ID;
    else process.env.BUILD_ID = prevBuildId;
    if (prevGithubSha === undefined) delete process.env.GITHUB_SHA;
    else process.env.GITHUB_SHA = prevGithubSha;
  });

  test("resolveCommitSha accepts uppercase 40-char hex SHAs and normalizes to lowercase", () => {
    delete process.env.BUILD_ID;
    process.env.GITHUB_SHA = "A1B2C3D4E5F60718293A4B5C6D7E8F9012345678";
    expect(resolveCommitSha()).toBe("a1b2c3d4e5f60718293a4b5c6d7e8f9012345678");
  });

  test("dnsStageSlug sanitizes non-positive or non-integer maxLen instead of slicing from end", () => {
    expect(dnsStageSlug("staging-alpha", -3)).toBe("staging-alpha");
    expect(dnsStageSlug("staging-alpha", 0)).toBe("staging-alpha");
    expect(dnsStageSlug("staging-alpha", Number.NaN)).toBe("staging-alpha");
    expect(dnsStageSlug("staging-alpha", 7)).toBe("staging");
  });

  test("resolveVerifySiteUrl handles http-prefixed hostnames and blocks non-HTTPS non-loopback or credentialed URLs", () => {
    expect(resolveVerifySiteUrl("http-staging.pages.dev")).toBe("https://http-staging.pages.dev");
    expect(resolveVerifySiteUrl("slop-date.pages.dev")).toBe("https://slop-date.pages.dev");
    expect(resolveVerifySiteUrl("https://slop-date.pages.dev/")).toBe("https://slop-date.pages.dev");
    expect(resolveVerifySiteUrl("http://127.0.0.1:5102")).toBe("http://127.0.0.1:5102");

    expect(() => resolveVerifySiteUrl("http://slop-date.pages.dev")).toThrow(/non-HTTPS/i);
    expect(() => resolveVerifySiteUrl("https://user:pass@slop-date.pages.dev")).toThrow(/credentials/i);
    expect(() => resolveVerifySiteUrl("   ")).toThrow(/Empty/i);
  });

  test("resolveStateBackendConfig rejects unknown ALCHEMY_STATE_STORE, normalizes case, and trims R2 prefix slashes", () => {
    expect(() =>
      resolveStateBackendConfig("production", "sites", { ALCHEMY_STATE_STORE: "cloudfare" }),
    ).toThrow(/Unsupported ALCHEMY_STATE_STORE/i);

    const cf = resolveStateBackendConfig("production", "sites", {
      ALCHEMY_STATE_STORE: "CLOUDFLARE",
      CLOUDFLARE_ACCOUNT_ID: "acct-123",
    });
    expect(cf).toEqual({ kind: "cloudflare", accountId: "acct-123" });

    const r2 = resolveStateBackendConfig("production", "sites", {
      CLOUDFLARE_ACCOUNT_ID: "acct-123",
      R2_STATE_BUCKET: "state-bucket",
      R2_STATE_ACCESS_KEY_ID: "ak",
      R2_STATE_SECRET_ACCESS_KEY: "sk",
      R2_STATE_PREFIX: "///custom/prefix///",
    });
    expect(r2).toMatchObject({ kind: "r2", prefix: "custom/prefix/" });
  });
});
