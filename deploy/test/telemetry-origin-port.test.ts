import { describe, expect, test } from "vitest";
import { handle, type Env } from "../router.ts";

const env = (siteHost = "ntwrk.party"): Env => ({
  ASSETS: { fetch: async () => new Response("asset") },
  BACKEND_ORIGIN: "https://api.example.test",
  APP_ID: "ntwrk",
  SITE_HOST: siteHost,
  TELEMETRY_SALT: "telemetry-salt-test",
});
const post = (origin: string, siteHost?: string) => handle(
  new Request("https://ntwrk.party/_t", {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ event: "page_view", path: "/" }),
  }),
  env(siteHost),
  (async () => { throw new Error("backend must not be called"); }) as never,
  () => 1_700_000_000_000,
);

describe("telemetry origin check", () => {
  test("another port or another host is refused", async () => {
    expect((await post("https://ntwrk.party:8443")).status).toBe(403);
    expect((await post("https://evil.example")).status).toBe(403);
    expect((await post("http://ntwrk.party")).status).toBe(403);
  });

  test("the site origin in its plain and dotted spellings is accepted", async () => {
    expect((await post("https://ntwrk.party")).status).toBe(204);
    expect((await post("https://ntwrk.party:443")).status).toBe(204);
    expect((await post("https://ntwrk.party.")).status).toBe(204);
    expect((await post("https://ntwrk.party", "NTWRK.PARTY.")).status).toBe(204);
  });
});
