import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

type VoiceList = {
  voices: Array<{ voice_id: string; name: string; category: string }>;
  has_more: boolean;
  total_count?: number;
  next_page_token: string | null;
};

describe("ElevenLabs v2 voices list", () => {
  let mock: MockServicesServer;
  const headers = { "x-mock-session": "elevenlabs-voices-search" };

  async function list(query = ""): Promise<VoiceList> {
    const res = await fetch(`${mock.url}/ops/elevenlabs/v2/voices${query}`, {
      headers,
    });
    expect(res.status).toBe(200);
    return (await res.json()) as VoiceList;
  }

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  it("lists premade voices with total_count when requested", async () => {
    const body = await list("?include_total_count=true");
    expect(body.voices.map((voice) => voice.name)).toEqual([
      "Rachel",
      "Bella",
      "Adam",
    ]);
    expect(body.has_more).toBe(false);
    expect(body.total_count).toBe(3);
    expect(body.next_page_token).toBeNull();
  });

  it("filters by search and category", async () => {
    const rachel = await list("?search=rachel");
    expect(rachel.voices.map((voice) => voice.name)).toEqual(["Rachel"]);
    const cloned = await list("?category=cloned");
    expect(cloned.voices).toEqual([]);
    expect(cloned.has_more).toBe(false);
  });

  it("honors page_size and next_page_token pagination", async () => {
    const first = await list("?page_size=2");
    expect(first.voices.map((voice) => voice.name)).toEqual(["Rachel", "Bella"]);
    expect(first.has_more).toBe(true);
    expect(first.next_page_token).toBe("EXAVITQu4vr4xnSDxMaL");
    const second = await list(
      `?page_size=2&next_page_token=${first.next_page_token}`,
    );
    expect(second.voices.map((voice) => voice.name)).toEqual(["Adam"]);
    expect(second.has_more).toBe(false);
    expect(second.next_page_token).toBeNull();
  });

  it("sorts by name and filters by voice_ids", async () => {
    const sorted = await list("?sort=name&sort_direction=asc");
    expect(sorted.voices.map((voice) => voice.name)).toEqual([
      "Adam",
      "Bella",
      "Rachel",
    ]);
    const byId = await list("?voice_ids=pNInz6obpgDQGcFmaJgB");
    expect(byId.voices.map((voice) => voice.name)).toEqual(["Adam"]);
  });
});
