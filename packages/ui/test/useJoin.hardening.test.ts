import { afterEach, describe, expect, it } from "vitest";
import { publicAppId } from "../../core/src/types.ts";
import {
  isSafeCloudRedirectUrl,
  readJoinAttribution,
  takeCloudReceipt,
} from "../src/hooks/useJoin.ts";

function installMockSessionStorage(initial: Record<string, string>) {
  const store = new Map<string, string>(Object.entries(initial));
  const sessionStorage = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
  };
  (globalThis as unknown as { window?: unknown }).window = { sessionStorage };
  return store;
}

describe("useJoin hardening", () => {
  afterEach(() => {
    delete (globalThis as unknown as { window?: unknown }).window;
  });

  it("falls back to priorCloudReceiptKey when career-cloud-join-receipt is blank or malformed", () => {
    const valid = "0123456789abcdef0123456789abcdef";
    const priorKey = `${publicAppId("career")}-cloud-join-receipt`;
    const store = installMockSessionStorage({
      "career-cloud-join-receipt": "corrupted-value",
      [priorKey]: valid,
    });
    expect(takeCloudReceipt()).toBe(valid);
    expect(store.size).toBe(0);
  });

  it("rejects non-http(s), protocol-relative, and control-character redirect URLs", () => {
    expect(isSafeCloudRedirectUrl("https://auth.example.com/start")).toBe(true);
    expect(isSafeCloudRedirectUrl("/auth/start")).toBe(true);
    expect(isSafeCloudRedirectUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeCloudRedirectUrl("data:text/html,<script>alert(1)</script>")).toBe(false);
    expect(isSafeCloudRedirectUrl("//evil.example.com/phish")).toBe(false);
    expect(isSafeCloudRedirectUrl("https://auth.example.com/\tbad")).toBe(false);
    expect(isSafeCloudRedirectUrl("   ")).toBe(false);
  });

  it("drops attribution fields containing ASCII control characters", () => {
    installMockSessionStorage({
      tn_attr_v1: JSON.stringify({
        utmSource: "ok_source",
        utmCampaign: "bad\u0007bell",
        ref: "clean-ref",
      }),
    });
    expect(readJoinAttribution()).toEqual({
      utmSource: "ok_source",
      ref: "clean-ref",
    });
  });
});
