import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SimClock } from "@thenetwork/core";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("LLM prompt cache is bound to the cached prefix", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({
      port: 0,
      clock: new SimClock(Date.UTC(2026, 10, 1, 14, 0, 0)),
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
      body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }),
    });
  });

  async function complete(
    messages: Array<{ role: string; content: string }>,
    promptCacheKey: string,
    model = "gpt-6-luna",
  ) {
    const res = await fetch(`${mock.url}/llm/surplus/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer test" },
      body: JSON.stringify({
        model,
        messages,
        prompt_cache_key: promptCacheKey,
      }),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as {
      usage: {
        prompt_tokens: number;
        buyer_cost_micro: number;
        prompt_tokens_details: { cached_tokens: number; cache_write_tokens: number };
      };
    };
  }

  it("reuses the cache for the same system prefix with different user content", async () => {
    const system = "You are a venue reranker for The Network. Rank venues by fit.";
    const first = await complete(
      [
        { role: "system", content: system },
        { role: "user", content: "Rank these three downtown venues for a Friday salon." },
      ],
      "venue-rerank-v1",
    );
    expect(first.usage.prompt_tokens_details.cached_tokens).toBe(0);
    expect(first.usage.prompt_tokens_details.cache_write_tokens).toBeGreaterThan(0);

    const second = await complete(
      [
        { role: "system", content: system },
        { role: "user", content: "Rank these five uptown venues for a Saturday brunch." },
      ],
      "venue-rerank-v1",
    );
    expect(second.usage.prompt_tokens_details.cached_tokens).toBeGreaterThan(0);
    expect(second.usage.prompt_tokens_details.cache_write_tokens).toBe(0);
  });

  it("misses when the same key is reused with a different system prompt", async () => {
    await complete(
      [
        { role: "system", content: "You are a venue reranker for The Network. Rank venues by fit." },
        { role: "user", content: "Rank these three downtown venues for a Friday salon." },
      ],
      "shared-key-v1",
    );

    const otherPrefix = await complete(
      [
        { role: "system", content: "You are a photo screener for The Network. Reject unsafe photos." },
        { role: "user", content: "Rank these three downtown venues for a Friday salon." },
      ],
      "shared-key-v1",
    );
    expect(otherPrefix.usage.prompt_tokens_details.cached_tokens).toBe(0);
    expect(otherPrefix.usage.prompt_tokens_details.cache_write_tokens).toBeGreaterThan(0);
  });

  it("reuses the cache for the same prompt without a system message", async () => {
    const messages = [
      { role: "user", content: "Evaluate outreach copy and return json for the spring campaign." },
    ];
    const first = await complete(messages, "mkt-cache-1");
    expect(first.usage.prompt_tokens_details.cached_tokens).toBe(0);

    const second = await complete(messages, "mkt-cache-1");
    expect(second.usage.prompt_tokens_details.cached_tokens).toBeGreaterThan(0);
    expect(second.usage.prompt_tokens_details.cache_write_tokens).toBe(0);
  });

  it("misses when the same key is reused with a different prompt and no system message", async () => {
    await complete(
      [{ role: "user", content: "Evaluate outreach copy and return json for the spring campaign." }],
      "mkt-cache-1",
    );

    const otherPrompt = await complete(
      [{ role: "user", content: "Summarise the network launch plan in detail for the board meeting." }],
      "mkt-cache-1",
    );
    expect(otherPrompt.usage.prompt_tokens_details.cached_tokens).toBe(0);
    expect(otherPrompt.usage.prompt_tokens_details.cache_write_tokens).toBeGreaterThan(0);
  });

  it("separates models and changes to later system instructions", async () => {
    const prompt = [
      { role: "system", content: "You rank venues for The Network." },
      { role: "system", content: "Order by distance to the neighborhood." },
      { role: "user", content: "Find a meeting place." },
    ];
    await complete(prompt, "shared-key");
    const otherModel = await complete(prompt, "shared-key", "other-fixture-model");
    expect(otherModel.usage.prompt_tokens_details.cached_tokens).toBe(0);
    prompt[1]!.content = "Order by opening time.";
    const changed = await complete(prompt, "shared-key");
    expect(changed.usage.prompt_tokens_details.cached_tokens).toBe(0);
  });
});
