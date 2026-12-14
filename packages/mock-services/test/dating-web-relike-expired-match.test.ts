import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SimClock } from "@thenetwork/core";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("dating web twin discover re-like after Bumble match expiry", () => {
  let mock: MockServicesServer;
  const startMs = Date.UTC(2026, 10, 1, 14, 0, 0);
  const profileId = "date_nyc_bumble_01";
  const seededMatchId = "match_nyc_bumble_exp18";

  beforeAll(async () => {
    mock = await startMockServices({
      port: 0,
      clock: new SimClock(startMs),
      seed: 42,
    });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ seed: 42, startMs }),
    });
  });

  async function jsonPost(path: string, body: Record<string, unknown>) {
    const res = await fetch(`${mock.url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return {
      status: res.status,
      json: (await res.json().catch(() => ({}))) as Record<string, unknown>,
    };
  }

  async function discoverLike() {
    const res = await fetch(`${mock.url}/web/bumble/discover`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ profileId, action: "like" }),
    });
    return { status: res.status, html: await res.text() };
  }

  async function matchesFor() {
    const res = await fetch(`${mock.url}/dating/bumble/v1/matches`);
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      matches: {
        id: string;
        profileId: string;
        unmatched: boolean;
        expired: boolean;
      }[];
    };
    return json.matches.filter((m) => m.profileId === profileId);
  }

  function matchIdFromDialog(html: string): string | undefined {
    return html.match(/data-match-id="([^"]+)"/)?.[1];
  }

  it("first web like reuses the seeded live match", async () => {
    const res = await discoverLike();
    expect(res.status).toBe(200);
    expect(matchIdFromDialog(res.html)).toBe(seededMatchId);
    const matches = await matchesFor();
    expect(matches).toHaveLength(1);
    expect(matches[0]?.id).toBe(seededMatchId);
    expect(matches[0]?.expired).toBe(false);
  });

  it("liking again while the match is live reuses it", async () => {
    const first = await discoverLike();
    expect(matchIdFromDialog(first.html)).toBe(seededMatchId);
    const before = await matchesFor();
    const second = await discoverLike();
    expect(second.status).toBe(200);
    expect(matchIdFromDialog(second.html)).toBe(seededMatchId);
    const after = await matchesFor();
    expect(after).toHaveLength(before.length);
    expect(after.map((m) => m.id)).toEqual([seededMatchId]);
  });

  it("liking again after expiry creates one fresh match that can be messaged", async () => {
    const first = await discoverLike();
    expect(matchIdFromDialog(first.html)).toBe(seededMatchId);
    await jsonPost("/_mock/clock", { advanceMs: 25 * 3_600_000 });
    const relike = await discoverLike();
    expect(relike.status).toBe(200);
    const freshId = matchIdFromDialog(relike.html);
    expect(freshId).toBeDefined();
    expect(freshId).not.toBe(seededMatchId);
    const live = await matchesFor();
    expect(live).toHaveLength(1);
    expect(live[0]?.id).toBe(freshId);
    const message = await jsonPost(
      `/dating/bumble/v1/matches/${freshId}/messages`,
      { text: "Hi again" },
    );
    expect(message.status).toBe(201);
    const stale = await jsonPost(`/dating/bumble/v1/matches/${seededMatchId}/messages`, { text: "stale" });
    expect(stale.status).toBe(410);
    const again = await discoverLike();
    expect(matchIdFromDialog(again.html)).toBe(freshId);
  });
});
