import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  buildMarketingAssets,
  commandCenterSecurityHeaders,
  renderCommandCenterCss,
  renderCommandCenterJs,
  renderMarketingHtml,
} from "../src/web-assets.ts";

describe("apps/marketing/src/web-assets hardening", () => {
  it("blocks CSP directive and header injection in commandCenterSecurityHeaders while admitting valid 128-bit+ nonces", () => {
    const validNonce = "dGVzdC1ub25jZS0xMjM0NTY=";
    const validCsp = commandCenterSecurityHeaders({ nonce: validNonce })["Content-Security-Policy"];
    expect(validCsp).toContain(`script-src 'self' 'nonce-${validNonce}'`);
    expect(validCsp).toContain(`style-src 'self' 'unsafe-inline' 'nonce-${validNonce}'`);

    const baselineCsp = commandCenterSecurityHeaders()["Content-Security-Policy"];
    const maliciousNonces = [
      "abc'; script-src https://evil.example 'nonce-xyz1234567890",
      "validprefix123456\r\nX-Injected: 1",
      "validprefix123456\u0000injected",
      "validprefix123456\u007finjected",
      "validprefix123456 'unsafe-eval'",
      "   ",
      "shortnonce12345",
      "a".repeat(260),
      "abcd=efghijklmnopqrst",
      "abcdefghijklmnop===",
    ];
    for (const bad of maliciousNonces) {
      const headers = commandCenterSecurityHeaders({ nonce: bad });
      expect(headers["Content-Security-Policy"]).toBe(baselineCsp);
      expect(headers["Content-Security-Policy"]).not.toContain("nonce-");
    }
  });

  it("snapshots opts.nonce at most once inside try/catch, fails closed on revoked proxies, and blocks prototype pollution or extra keys", () => {
    const baselineCsp = commandCenterSecurityHeaders()["Content-Security-Policy"];

    const revoked = Proxy.revocable<{ nonce?: string }>({ nonce: "dGVzdC1ub25jZS0xMjM0NTY=" }, {});
    revoked.revoke();
    expect(commandCenterSecurityHeaders(revoked.proxy)["Content-Security-Policy"]).toBe(baselineCsp);

    let reads = 0;
    const toctouOpts = {
      get nonce() {
        reads += 1;
        return reads === 1
          ? "YWJjZGVmZ2hpamtsbW5vcHFycw=="
          : "evil'; script-src https://attacker.example '";
      },
    };
    const toctouCsp = commandCenterSecurityHeaders(toctouOpts)["Content-Security-Policy"];
    expect(reads).toBe(1);
    expect(toctouCsp).toContain("script-src 'self' 'nonce-YWJjZGVmZ2hpamtsbW5vcHFycw=='");
    expect(toctouCsp).not.toContain("attacker.example");

    const protoCarrier = Object.create({ nonce: "YWJjZGVmZ2hpamtsbW5vcHFycw==" }) as { nonce?: string };
    expect(commandCenterSecurityHeaders(protoCarrier)["Content-Security-Policy"]).toBe(baselineCsp);

    const extraKeyOpts = { nonce: "YWJjZGVmZ2hpamtsbW5vcHFycw==", extra: "unexpected" } as { nonce?: string };
    expect(commandCenterSecurityHeaders(extraKeyOpts)["Content-Security-Policy"]).toBe(baselineCsp);
  });

  it("freezes MarketingWebAssets and PrecompressedMarketingAsset properties so mutations cannot poison cachedAssets", async () => {
    const assets = await buildMarketingAssets(false);
    const originalHtml = assets.html;
    const originalEtag = assets.css.etag;

    expect(Object.isFrozen(assets)).toBe(true);
    expect(Object.isFrozen(assets.css)).toBe(true);
    expect(Object.isFrozen(assets.js)).toBe(true);

    expect(() => {
      (assets as { html: string }).html = "<script>poisoned()</script>";
    }).toThrow(TypeError);
    expect(() => {
      (assets.css as { etag: string }).etag = '"forged"';
    }).toThrow(TypeError);

    expect(renderMarketingHtml()).toBe(originalHtml);
    const next = await buildMarketingAssets(false);
    expect(next.html).toBe(originalHtml);
    expect(next.css.etag).toBe(originalEtag);
  });

  it("returns isolated raw and gzipped Buffer copies so in-place byte writes preserve cached ETag integrity and renderers", async () => {
    const first = await buildMarketingAssets(false);
    const expectedCssHash = `"${createHash("sha256").update(first.css.raw).digest("hex").slice(0, 16)}"`;
    const expectedCssText = first.css.raw.toString("utf8");
    const expectedJsText = first.js.raw.toString("utf8");
    expect(first.css.etag).toBe(expectedCssHash);

    first.css.raw.fill(0);
    first.css.gzipped.fill(0);
    first.js.raw.fill(0);
    first.js.gzipped.fill(0);

    const second = await buildMarketingAssets(false);
    expect(second.css.raw.toString("utf8")).toBe(expectedCssText);
    expect(gunzipSync(second.css.gzipped).toString("utf8")).toBe(expectedCssText);
    expect(`"${createHash("sha256").update(second.css.raw).digest("hex").slice(0, 16)}"`).toBe(second.css.etag);
    expect(second.js.raw.toString("utf8")).toBe(expectedJsText);
    expect(gunzipSync(second.js.gzipped).toString("utf8")).toBe(expectedJsText);
    expect(renderCommandCenterCss()).toBe(expectedCssText);
    expect(renderCommandCenterJs()).toBe(expectedJsText);
  });

  it("enforces strict boolean development===true semantics and deduplicates concurrent production builds with isolated buffers", async () => {
    const [prodA, prodB, stringFalse] = await Promise.all([
      buildMarketingAssets(false),
      buildMarketingAssets(false),
      buildMarketingAssets("false" as unknown as boolean),
    ]);
    const devAssets = await buildMarketingAssets(true);

    expect(prodA.js.etag).toBe(prodB.js.etag);
    expect(stringFalse.js.etag).toBe(prodA.js.etag);
    expect(prodA.js.raw.length).toBeLessThan(devAssets.js.raw.length);
    expect(prodA.css.raw).not.toBe(prodB.css.raw);
    expect(prodA.js.raw).not.toBe(prodB.js.raw);
  });
});
