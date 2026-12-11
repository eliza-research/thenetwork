import { afterEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("Workers AI twin authorization scheme", () => {
  const servers: MockServicesServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.stop(true);
    }
  });

  it("accepts the Bearer scheme in any case, and still refuses a missing token", async () => {
    const mock = await startMockServices({ seed: 2128 });
    servers.push(mock);
    const ask = (authorization: string) =>
      fetch(`${mock.url}/cf/client/v4/accounts/acc_twin/ai/run/@cf/cloudflare/clef-flash`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization },
        body: JSON.stringify({
          questions: { "gate.one_adult": { type: "noul", instructions: "One adult?" } },
        }),
      });

    // RFC 9110: auth-scheme names are case-insensitive.
    expect((await ask("Bearer twin-token")).status).toBe(200);
    expect((await ask("bearer twin-token")).status).toBe(200);
    expect((await ask("BEARER twin-token")).status).toBe(200);
    expect((await ask("Bearer")).status).toBe(401);
    expect((await ask("Basic twin-token")).status).toBe(401);
  });
});
