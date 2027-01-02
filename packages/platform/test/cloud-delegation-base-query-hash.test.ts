import { describe, expect, test } from "vitest";
import { productionCloudDelegation } from "../src/cloud-delegation.ts";

const SECRET = "s".repeat(40);
const DEV_ENV = { PLATFORM_ENV: "dev" } as const;

async function observedExchangeUrl(apiOrigin: string): Promise<string> {
  let requested = "";
  const client = productionCloudDelegation({
    secret: SECRET,
    now: () => 1_700_000_000_000,
    env: DEV_ENV,
    apiOrigin,
    fetch: async (input) => {
      requested = input instanceof Request ? input.url : String(input);
      return new Response(JSON.stringify({ ok: false }), {
        status: 403,
        headers: { "content-type": "application/json" },
      });
    },
  });
  await client.exchange("love", "code", "verifier");
  return requested;
}

describe("productionCloudDelegation base URL resolution", () => {
  test.each([
    "http://127.0.0.1:4100/cloud?x=1",
    "http://127.0.0.1:4100/cloud?",
    "http://127.0.0.1:4100/cloud#frag",
    "http://127.0.0.1:4100/cloud#",
    "http://127.0.0.1:4100/?x=1",
    "http://127.0.0.1:4100/?",
    "http://127.0.0.1:4100/#frag",
    "http://127.0.0.1:4100/#",
  ])("rejects simulation loopback base with query or fragment (%s)", async (raw) => {
    expect(await observedExchangeUrl(raw)).toBe("https://api.eliza.app/api/auth/sso-bridge/network/exchange");
  });

  test("preserves clean loopback origin and /cloud mount in dev simulation", async () => {
    expect(await observedExchangeUrl("http://127.0.0.1:4100")).toBe("http://127.0.0.1:4100/api/auth/sso-bridge/network/exchange");
    expect(await observedExchangeUrl("http://127.0.0.1:4100/")).toBe("http://127.0.0.1:4100/api/auth/sso-bridge/network/exchange");
    expect(await observedExchangeUrl("http://127.0.0.1:4100/cloud")).toBe("http://127.0.0.1:4100/cloud/api/auth/sso-bridge/network/exchange");
    expect(await observedExchangeUrl("http://127.0.0.1:4100/cloud/")).toBe("http://127.0.0.1:4100/cloud/api/auth/sso-bridge/network/exchange");
  });
});
