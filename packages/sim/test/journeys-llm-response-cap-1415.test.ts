import { describe, expect, test } from "vitest";
import { JourneyLLMCache } from "../src/journeys/llmCache.ts";

describe("journeys LLM upstream response bound", () => {
  test("an oversized upstream body is refused instead of buffered and cached whole", async () => {
    const cache = new JourneyLLMCache({
      cachePath: null,
      upstreamFetch: async () => new Response("x".repeat(17 * 1024 * 1024), { status: 200 }),
    });
    await expect(cache.fetch("https://llm.example/v1/chat", { method: "POST", body: "{}" })).rejects.toThrow(/size bound/);
    expect(cache.size).toBe(0);
  });
  test("a normal completion still returns and caches", async () => {
    const body = JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "hello" } }] });
    const cache = new JourneyLLMCache({
      cachePath: null,
      upstreamFetch: async () => new Response(body, { status: 200, headers: { "content-type": "application/json" } }),
    });
    const res = await cache.fetch("https://llm.example/v1/chat", { method: "POST", body: "{}" });
    expect(await res.text()).toBe(body);
    expect(cache.size).toBe(1);
  });
});
