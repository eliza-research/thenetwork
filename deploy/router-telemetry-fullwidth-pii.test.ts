import { describe, expect, test } from "vitest";
import { handle, type Env } from "./router.ts";

const NOW = Date.UTC(2026, 9, 8, 15, 0, 0);

const env: Env = {
  ASSETS: { fetch: async () => new Response("asset", { status: 200 }) },
  BACKEND_ORIGIN: "https://api.example.test",
  APP_ID: "slop",
  SITE_HOST: "slop.date",
  PLATFORM_PROXY_SECRET: "test-proxy-secret",
};

function post(body: Record<string, string>) {
  return handle(
    new Request("https://slop.date/_t", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://slop.date", "sec-fetch-site": "same-origin" },
      body: JSON.stringify({ event: "site_visit", path: "/", ...body }),
    }),
    env,
    fetch,
    () => NOW,
  );
}

describe("telemetry zero-PII schema", () => {
  test("fullwidth phone and email values are refused like their ASCII forms", async () => {
    expect((await post({ utmCampaign: "launch ２１２ ５５５ ０１０１" })).status).toBe(400);
    expect((await post({ utmCampaign: "launch＋１２１２５５５０１０１" })).status).toBe(400);
    expect((await post({ ref: "ｕｓｅｒ＠ｅｘａｍｐｌｅ．ｃｏｍ" })).status).toBe(400);
  });

  test("a dated campaign still passes", async () => {
    expect((await post({ utmCampaign: "nyc-launch-2026-12-05", ref: "2026.12.05" })).status).toBe(204);
  });
});
