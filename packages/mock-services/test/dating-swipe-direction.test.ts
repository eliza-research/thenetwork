import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("dating swipe direction validation", () => {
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

  const swipe = async (profileId: string, direction: string) => {
    const res = await fetch(`${server.url}/dating/hinge/v1/swipe`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ profileId, direction }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  test("an unknown direction is refused instead of recording a like, and a padded pass still passes", async () => {
    const feed = await fetch(`${server.url}/dating/hinge/v1/feed?city=nyc`);
    expect(feed.status).toBe(200);
    const feedBody = (await feed.json()) as { profiles: Array<{ id: string }> };
    expect(feedBody.profiles.length).toBeGreaterThan(0);
    const profileId = feedBody.profiles[0]!.id;

    const matchesBefore = (await (await fetch(`${server.url}/dating/hinge/v1/matches`)).json()) as {
      total: number;
    };

    const bogus = await swipe(profileId, "sideways");
    expect(bogus.status).toBe(400);
    expect(bogus.body.error).toBe("invalid_direction");

    const paddedPass = await swipe(profileId, " pass ");
    expect(paddedPass.status).toBe(200);
    expect(paddedPass.body.action).toBe("passed");
    expect(paddedPass.body.matched).toBe(false);

    const matchesAfter = (await (await fetch(`${server.url}/dating/hinge/v1/matches`)).json()) as {
      total: number;
    };
    expect(matchesAfter.total).toBe(matchesBefore.total);

    const right = await swipe(profileId, "right");
    expect([200, 201]).toContain(right.status);
    expect(right.body.ok).toBe(true);
  });
});
