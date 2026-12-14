import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

interface FeedProfile {
  id: string;
  isAdversarial?: boolean;
}

async function feed(server: MockServicesServer, query: string): Promise<FeedProfile[]> {
  const res = await fetch(`${server.url}/dating/hinge/v1/feed?city=nyc${query}`);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { profiles: FeedProfile[] };
  return body.profiles;
}

describe("dating feed excludeAdversarial reads boolean case variants", () => {
  let server: MockServicesServer;

  beforeAll(async () => {
    server = await startMockServices({ seed: 42, startMs: Date.UTC(2026, 10, 18, 15, 0, 0) });
  });

  afterAll(async () => {
    await server?.stop(true);
  });

  beforeEach(async () => {
    await fetch(`${server.url}/_mock/reset`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 18, 15, 0, 0) }),
    });
  });

  test("TRUE and True exclude adversarial profiles like true", async () => {
    const all = await feed(server, "");
    expect(all.some((p) => p.isAdversarial)).toBe(true);
    const lower = await feed(server, "&excludeAdversarial=true");
    expect(lower.some((p) => p.isAdversarial)).toBe(false);
    expect(lower.length).toBeLessThan(all.length);
    for (const value of ["TRUE", "True"]) {
      const profiles = await feed(server, `&excludeAdversarial=${value}`);
      expect(profiles.some((p) => p.isAdversarial)).toBe(false);
      expect(profiles.length).toBe(lower.length);
    }
  });

  test("false and absent values keep adversarial profiles", async () => {
    const all = await feed(server, "");
    for (const value of ["false", "FALSE", "yes", "1"]) {
      const profiles = await feed(server, `&excludeAdversarial=${value}`);
      expect(profiles.length).toBe(all.length);
    }
  });
});
