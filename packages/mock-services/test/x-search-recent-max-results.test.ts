import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

type Tweet = { id: string; text: string };

describe("x twin recent search max_results", () => {
  let server: MockServicesServer;
  const ids: string[] = [];

  beforeAll(async () => {
    server = await startMockServices({ seed: 42, startMs: Date.UTC(2026, 11, 17, 6, 0, 0) });
    for (let i = 1; i <= 12; i += 1) {
      const res = await fetch(`${server.url}/social/x/2/tweets`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-mock-session": "x-search-recent" },
        body: JSON.stringify({ text: `run1313bmarker post ${String(i).padStart(2, "0")}` }),
      });
      expect(res.status).toBe(201);
      const payload = (await res.json()) as { data: { id: string } };
      ids.push(payload.data.id);
    }
  });

  afterAll(async () => {
    await server?.stop(true);
  });

  async function search(params: string): Promise<Tweet[]> {
    const res = await fetch(`${server.url}/social/x/2/tweets/search/recent?query=run1313bmarker${params}`, {
      headers: { "x-mock-session": "x-search-recent" },
    });
    expect(res.status).toBe(200);
    const payload = (await res.json()) as { data: Tweet[]; meta: { result_count: number } };
    expect(payload.meta.result_count).toBe(payload.data.length);
    return payload.data;
  }

  test("defaults to the 10 most recent posts, newest first", async () => {
    const hits = await search("");
    expect(hits.map((h) => h.id)).toEqual([...ids].reverse().slice(0, 10));
  });

  test("max_results=100 returns every match, newest first", async () => {
    const hits = await search("&max_results=100");
    expect(hits.map((h) => h.id)).toEqual([...ids].reverse());
  });
});
