import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "@vibestack/thenetwork";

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

async function unmatch(server: MockServicesServer, matchId: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${server.url}/dating/hinge/v1/matches/${matchId}/unmatch`, { method: "POST" });
  const body = (await res.json()) as Record<string, unknown>;
  return { status: res.status, body };
}

describe("dating repeat unmatch is rejected once the match is unmatched", () => {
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

  test("unmatching an already unmatched match returns 410 and emits no second webhook", async () => {
    const registered = await fetch(`${server.url}/_mock/webhooks/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ service: "dating", events: ["match.unmatched"], url: `${server.url}/telemetry/sink` }),
    });
    expect(registered.status).toBe(201);
    const profileId = await firstHingeProfileId(server);
    const first = await createMatch(server, profileId);
    expect(first.status).toBe(201);
    const once = await unmatch(server, first.id);
    expect(once.status).toBe(200);
    const twice = await unmatch(server, first.id);
    const { history } = (await (await fetch(`${server.url}/_mock/webhooks`)).json()) as {
      history: Array<{ service: string; eventType: string; status: number }>;
    };
    expect(history).toEqual([expect.objectContaining({ service: "dating", eventType: "match.unmatched", status: 200 })]);
    expect(twice.status).toBe(410);
    expect(twice.body).toEqual({ error: "match_unmatched", matchId: first.id });
  });

  test("unmatching a fresh match still returns 200", async () => {
    const profileId = await firstHingeProfileId(server);
    const first = await createMatch(server, profileId);
    expect(first.status).toBe(201);
    const once = await unmatch(server, first.id);
    expect(once.status).toBe(200);
    expect(once.body.action).toBe("unmatch");
  });

  test("messaging and rematching after unmatch keep working", async () => {
    const profileId = await firstHingeProfileId(server);
    const first = await createMatch(server, profileId);
    expect(first.status).toBe(201);
    const once = await unmatch(server, first.id);
    expect(once.status).toBe(200);
    const message = await fetch(`${server.url}/dating/hinge/v1/matches/${first.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "hello again" }),
    });
    expect(message.status).toBe(410);
    const second = await createMatch(server, profileId);
    expect(second.status).toBe(201);
    expect(second.id).not.toBe(first.id);
  });
});
