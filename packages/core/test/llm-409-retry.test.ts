import { describe, expect, test } from "vitest";
import { OpenAILLM } from "../src/llm.ts";

const okBody = JSON.stringify({
  model: "gpt-6-luna",
  choices: [{ finish_reason: "stop", message: { content: "ok" } }],
  usage: { prompt_tokens: 1, completion_tokens: 1 },
});

describe("LLM 409 handling", () => {
  test("falls back to the next endpoint on a 409 conflict", async () => {
    const seen: string[] = [];
    const client = new OpenAILLM("primary-key", "gpt-6-luna", "https://primary.example/v1", {
      retryBaseMs: 1,
      fetch: async (url) => {
        seen.push(url);
        return url.startsWith("https://primary.example")
          ? new Response("engine overloaded", { status: 409 })
          : new Response(okBody, { status: 200, headers: { "content-type": "application/json" } });
      },
    }, [{ baseUrl: "https://fallback.example/v1", apiKey: "fallback-key" }]);
    await expect(client.chat([{ role: "user", content: "hi" }])).resolves.toBe("ok");
    expect(seen).toHaveLength(2);
  });

  test("retries a 409 on the last endpoint and still fails fast on 400", async () => {
    let calls = 0;
    const retrying = new OpenAILLM("key", "gpt-6-luna", "https://only.example/v1", {
      retryBaseMs: 1,
      maxRetries: 2,
      rand: () => 0,
      fetch: async () => {
        calls += 1;
        return calls === 1
          ? new Response("conflict", { status: 409 })
          : new Response(okBody, { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    await expect(retrying.chat([{ role: "user", content: "hi" }])).resolves.toBe("ok");
    expect(calls).toBe(2);

    let badCalls = 0;
    const failing = new OpenAILLM("key", "gpt-6-luna", "https://only.example/v1", {
      retryBaseMs: 1,
      fetch: async () => {
        badCalls += 1;
        return new Response("bad request", { status: 400 });
      },
    });
    await expect(failing.chat([{ role: "user", content: "hi" }])).rejects.toMatchObject({ status: 400 });
    expect(badCalls).toBe(1);
  });
});
