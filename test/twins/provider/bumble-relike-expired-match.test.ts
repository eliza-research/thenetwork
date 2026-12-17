import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SimClock } from "../../../packages/core/src/index.ts";
import { startMockServices, type MockServicesServer } from "@vibestack/thenetwork";

async function jsonPost(url: string, body: Record<string, unknown> = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}

describe("bumble re-like after match expiry", () => {
  let mock: MockServicesServer;
  const startMs = Date.UTC(2026, 10, 1, 14, 0, 0);

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, clock: new SimClock(startMs), seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  beforeEach(async () => {
    await jsonPost(`${mock.url}/_mock/reset`, { seed: 42, startMs });
  });

  it("creates a fresh match instead of returning the expired one", async () => {
    const first = await jsonPost(`${mock.url}/dating/bumble/v1/like`, { profileId: "date_nyc_bumble_01" });
    expect(first.status).toBe(201);
    expect(first.json.matched).toBe(true);
    const firstMatchId = first.json.match.id as string;
    expect(first.json.match.expired).toBe(false);

    const relikeLive = await jsonPost(`${mock.url}/dating/bumble/v1/like`, { profileId: "date_nyc_bumble_01" });
    expect(relikeLive.json.match.id).toBe(firstMatchId);

    await jsonPost(`${mock.url}/_mock/clock`, { advanceMs: 25 * 3_600_000 });

    const relikeExpired = await jsonPost(`${mock.url}/dating/bumble/v1/like`, { profileId: "date_nyc_bumble_01" });
    expect(relikeExpired.status).toBe(201);
    expect(relikeExpired.json.matched).toBe(true);
    expect(relikeExpired.json.match.id).not.toBe(firstMatchId);
    expect(relikeExpired.json.match.expired).toBe(false);

    const listRes = await fetch(`${mock.url}/dating/bumble/v1/matches`);
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as Record<string, any>;
    const forProfile = (list.matches as Array<Record<string, any>>).filter(
      (m) => m.profileId === "date_nyc_bumble_01",
    );
    expect(forProfile).toHaveLength(1);
    expect(forProfile[0]!.id).toBe(relikeExpired.json.match.id);
    expect(forProfile[0]!.expired).toBe(false);
    expect(forProfile[0]!.unmatched).toBe(false);

    const messaged = await jsonPost(
      `${mock.url}/dating/bumble/v1/matches/${relikeExpired.json.match.id}/messages`,
      { text: "Hi again" },
    );
    expect(messaged.status).not.toBe(410);
  });
});
