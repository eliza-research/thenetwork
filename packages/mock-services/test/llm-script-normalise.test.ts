import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("llm script normalisation", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("fires a padded provider/match script with a length finish", async () => {
    const script = await post("/_mock/llm/script", { provider: " OpenAI ", match: " hello ", finishReason: " Length ", content: "scripted", promptTokens: 10.9, completionTokens: -2 });
    expect(script.status).toBe(200);
    const chat = await post("/llm/openai/v1/chat/completions", { model: " gpt-6-luna ", messages: [{ role: " User ", content: "hello world" }] }, { authorization: "bearer test-key" });
    expect(chat.status).toBe(200);
    const body = (await chat.json()) as { choices: Array<{ finish_reason: string }>; usage: { prompt_tokens: number; completion_tokens: number } };
    expect(body.choices[0]!.finish_reason).toBe("length");
    expect(body.usage.prompt_tokens).toBe(10);
    expect(body.usage.completion_tokens).toBeGreaterThanOrEqual(0);
  });
});
