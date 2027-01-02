import { describe, expect, test } from "vitest";
import { OpenAILLM } from "../src/llm.ts";

describe("LLM response body cap", () => {
  test("an oversized 200 body is a bad response and the stream is cancelled, not read whole", async () => {
    let pulls = 0;
    let cancelled = false;
    const head = new TextEncoder().encode(
      `{"choices":[{"finish_reason":"stop","message":{"content":"ok"}}],"padding":"`,
    );
    const chunk = new Uint8Array(64 * 1024).fill(0x78); // "x"
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        if (pulls === 1) controller.enqueue(head);
        else if (pulls <= 80) controller.enqueue(chunk); // about 5 MiB in all
        else if (pulls === 81) controller.enqueue(new TextEncoder().encode(`"}`));
        else controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    const llm = new OpenAILLM("synthetic-token", "gpt-6-luna", "https://llm.example/v1", {
      maxRetries: 0,
      retryBaseMs: 1,
      fetch: async () => new Response(body, { status: 200, headers: { "content-type": "application/json" } }),
    });
    await expect(llm.chat([{ role: "user", content: "Hi" }])).rejects.toMatchObject({ code: "bad_response" });
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(80);
  });

  test("a normal-sized 200 body still returns its content", async () => {
    const llm = new OpenAILLM("synthetic-token", "gpt-6-luna", "https://llm.example/v1", {
      fetch: async () =>
        new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    await expect(llm.chat([{ role: "user", content: "Hi" }])).resolves.toBe("ok");
  });
});
