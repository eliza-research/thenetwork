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
  test("spelled-out email values are refused like their address form", async () => {
    for (const utmCampaign of [
      "launch sam at gmail dot com",
      "launch sam [at] gmail [dot] com",
      "launch sam(at)gmail(dot)com",
      "launch sam at mail dot example dot org",
    ]) {
      expect((await post({ utmCampaign })).status, utmCampaign).toBe(400);
    }
    expect((await post({ ref: "sam at gmail dot com" })).status).toBe(400);
  });

  test("ordinary campaign wording still passes", async () => {
    expect((await post({ utmCampaign: "meet at noon" })).status).toBe(204);
    expect((await post({ utmCampaign: "nyc-launch-2026-12-05" })).status).toBe(204);
  });
});
