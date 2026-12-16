import { describe, expect, test } from "vitest";
import { handle, type Env } from "./router.ts";

describe("rewritten static HTML response headers", () => {
  test("does not keep the asset's content-length or etag after replacing the Turnstile placeholder", async () => {
    const html = `<!doctype html><html><head><meta name="turnstile-script-url" content="{{TURNSTILE_SCRIPT_URL}}"></head><body>ok</body></html>`;
    const env: Env = {
      ASSETS: {
        fetch: async () =>
          new Response(html, {
            status: 200,
            headers: {
              "content-type": "text/html; charset=utf-8",
              "content-length": String(new TextEncoder().encode(html).length),
              etag: '"asset-v1"',
              "content-encoding": "gzip",
            },
          }),
      },
      BACKEND_ORIGIN: "https://api.example.test",
      APP_ID: "slop",
      SITE_HOST: "slop.date",
      PLATFORM_ENV: "production",
      PLATFORM_PROXY_SECRET: "test-proxy-secret",
    };

    const res = await handle(new Request("https://slop.date/"), env, fetch, () => Date.UTC(2026, 11, 16));
    const body = await res.text();

    expect(body).toContain('content=""');
    expect(body).not.toContain("{{TURNSTILE_SCRIPT_URL}}");
    // The placeholder replacement changes the byte length, so the asset's
    // validators describe a different representation than the one returned.
    expect(res.headers.get("content-length")).not.toBe(String(new TextEncoder().encode(html).length));
    expect(res.headers.get("etag")).toBeNull();
    expect(res.headers.get("content-encoding")).toBeNull();
  });
});
