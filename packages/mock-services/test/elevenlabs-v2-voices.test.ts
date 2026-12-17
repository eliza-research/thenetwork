import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

interface VoicesPage {
  voices: Array<{ voice_id: string; name: string; category: string }>;
  has_more: boolean;
  next_page_token: string | null;
  total_count?: number;
}

describe("elevenlabs v2 voices list", () => {
  let server: MockServicesServer;

  beforeAll(async () => {
    server = await startMockServices({ seed: 42, startMs: Date.UTC(2026, 11, 18, 2, 15, 0) });
  });

  afterAll(async () => {
    await server?.stop(true);
  });

  async function voices(query = ""): Promise<VoicesPage> {
    const res = await fetch(`${server.url}/ops/elevenlabs/v2/voices${query}`);
    expect(res.status).toBe(200);
    return (await res.json()) as VoicesPage;
  }

  it("answers the documented v2 endpoint from the premade voices", async () => {
    const page = await voices();
    expect(page.voices.map((voice) => voice.name)).toEqual(["Rachel", "Bella", "Adam"]);
    expect(page.has_more).toBe(false);
    expect(page.next_page_token).toBeNull();
    expect(page.total_count).toBeUndefined();
  });

  it("honors search, category and voice_ids", async () => {
    expect((await voices("?search=rach")).voices.map((voice) => voice.name)).toEqual(["Rachel"]);
    expect((await voices("?category=premade")).voices).toHaveLength(3);
    expect((await voices("?category=cloned")).voices).toEqual([]);
    const byIds = await voices(
      "?voice_ids=EXAVITQu4vr4xnSDxMaL,pNInz6obpgDQGcFmaJgB&voice_ids=missing",
    );
    expect(byIds.voices.map((voice) => voice.name)).toEqual(["Bella", "Adam"]);
  });

  it("paginates with page_size and next_page_token", async () => {
    const first = await voices("?page_size=2");
    expect(first.voices.map((voice) => voice.name)).toEqual(["Rachel", "Bella"]);
    expect(first.has_more).toBe(true);
    expect(first.next_page_token).not.toBeNull();
    const second = await voices(`?page_size=2&next_page_token=${first.next_page_token}`);
    expect(second.voices.map((voice) => voice.name)).toEqual(["Adam"]);
    expect(second.has_more).toBe(false);
    expect(second.next_page_token).toBeNull();
  });

  it("sorts by name and reports total_count only when requested", async () => {
    const ascending = await voices("?sort=name&sort_direction=asc&include_total_count=true");
    expect(ascending.voices.map((voice) => voice.name)).toEqual(["Adam", "Bella", "Rachel"]);
    expect(ascending.total_count).toBe(3);
    const descending = await voices("?sort=name&sort_direction=desc&search=bel&include_total_count=true");
    expect(descending.voices.map((voice) => voice.name)).toEqual(["Bella"]);
    expect(descending.total_count).toBe(1);
  });
});
