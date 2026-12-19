import { describe, expect, test } from "vitest";
import { webhookPoster } from "./ops.ts";

describe("webhookPoster response body", () => {
  test("a huge reply body is cancelled after the drain cap, not buffered whole", async () => {
    let pulls = 0;
    const fetchFn = (async () => new Response(new ReadableStream({
      pull(controller) {
        pulls++;
        controller.enqueue(new Uint8Array(16 * 1024));
      },
    }))) as typeof fetch;
    await expect(webhookPoster("https://alerts.example/hook", fetchFn)({ text: "hi" })).resolves.toBe(true);
    // 64 KiB cap / 16 KiB chunks: a handful of pulls, never the whole endless body.
    expect(pulls).toBeLessThanOrEqual(6);
  });

  test("a small reply is drained and its status still decides ok", async () => {
    const okFetch = (async () => new Response("ok")) as typeof fetch;
    await expect(webhookPoster("https://alerts.example/hook", okFetch)({ text: "hi" })).resolves.toBe(true);
    const badFetch = (async () => new Response("no", { status: 500 })) as typeof fetch;
    await expect(webhookPoster("https://alerts.example/hook", badFetch)({ text: "hi" })).resolves.toBe(false);
  });
});
