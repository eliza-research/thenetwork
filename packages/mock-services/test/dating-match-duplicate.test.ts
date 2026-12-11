import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

async function firstHingeProfileId(server: MockServicesServer): Promise<string> {
  const res = await fetch(`${server.url}/dating/hinge/v1/feed?city=nyc`);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { profiles: Array<{ id: string }> };
  expect(body.profiles.length).toBeGreaterThan(0);
  return body.profiles[0]!.id;
}

async function createMatch(server: MockServicesServer, profileId: string): Promise<{ status: number; id: string }> {
  const res = await fetch(`${server.url}/dating/hinge/v1/match`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ profileId }),
  });
  const body = (await res.json()) as { match: { id: string } };
  return { status: res.status, id: body.match.id };
}

async function activeMatchesFor(server: MockServicesServer, profileId: string): Promise<string[]> {
  const res = await fetch(`${server.url}/dating/hinge/v1/matches`);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { matches: Array<{ id: string; profileId: string }> };
  return body.matches.filter((m) => m.profileId === profileId).map((m) => m.id);
}

describe("dating match endpoint does not duplicate an active match", () => {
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

  test("matching the same profile twice returns the same match", async () => {
    const profileId = await firstHingeProfileId(server);
    const first = await createMatch(server, profileId);
    expect(first.status).toBe(201);
    const second = await createMatch(server, profileId);
    expect(second.status).toBe(201);
    expect(second.id).toBe(first.id);
    expect(await activeMatchesFor(server, profileId)).toEqual([first.id]);
  });

  test("matching a different profile still creates a new match", async () => {
    const res = await fetch(`${server.url}/dating/hinge/v1/feed?city=nyc`);
    const body = (await res.json()) as { profiles: Array<{ id: string }> };
    expect(body.profiles.length).toBeGreaterThan(1);
    const first = await createMatch(server, body.profiles[0]!.id);
    const second = await createMatch(server, body.profiles[1]!.id);
    expect(second.id).not.toBe(first.id);
    expect(await activeMatchesFor(server, body.profiles[0]!.id)).toEqual([first.id]);
    expect(await activeMatchesFor(server, body.profiles[1]!.id)).toEqual([second.id]);
  });

  test("matching again after unmatch creates a fresh match", async () => {
    const profileId = await firstHingeProfileId(server);
    const first = await createMatch(server, profileId);
    const unmatch = await fetch(`${server.url}/dating/hinge/v1/matches/${first.id}/unmatch`, { method: "POST" });
    expect(unmatch.status).toBe(200);
    const second = await createMatch(server, profileId);
    expect(second.id).not.toBe(first.id);
    expect(await activeMatchesFor(server, profileId)).toEqual([second.id]);
  });
});
