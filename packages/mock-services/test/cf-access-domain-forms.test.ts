import { describe, expect, test } from "vitest";
import { ensureCfAccessKeys } from "../src/services/cf-access.ts";
import { createSessionState } from "../src/state.ts";

const START_MS = Date.UTC(2026, 10, 15, 14, 0, 0);

describe("cf-access twin team domain forms", () => {
  test("an uppercase scheme and path resolve to the team domain", async () => {
    const state = createSessionState("net49-cf-a", 1, START_MS);
    const twin = await ensureCfAccessKeys(state, START_MS, "HTTPS://Acme.CloudflareAccess.com/login");
    expect(twin.domain).toBe("acme.cloudflareaccess.com");
    expect(twin.issuer).toBe("https://acme.cloudflareaccess.com");
    expect(twin.team).toBe("acme");
  });

  test("port, trailing dot, and query spellings resolve to the team domain", async () => {
    const state = createSessionState("net49-cf-b", 1, START_MS);
    const twin = await ensureCfAccessKeys(state, START_MS, "acme.cloudflareaccess.com.:443?next=/home");
    expect(twin.domain).toBe("acme.cloudflareaccess.com");
    expect(twin.issuer).toBe("https://acme.cloudflareaccess.com");
    expect(twin.team).toBe("acme");
  });
});
