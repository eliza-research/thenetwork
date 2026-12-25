import { describe, expect, test } from "vitest";
import { serveHttp } from "../src/runtime/http.ts";

describe("serveHttp HEAD responses", () => {
  test("cancels the handler response body instead of leaving its stream open", async () => {
    let cancelled = false;
    const server = await serveHttp({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(new ReadableStream({
        pull(controller) {
          controller.enqueue(new TextEncoder().encode("x".repeat(1024)));
        },
        cancel() {
          cancelled = true;
        },
      })),
    });
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/`, { method: "HEAD" });
      expect(response.status).toBe(200);
      await expect.poll(() => cancelled).toBe(true);
    } finally {
      await server.stop(true);
    }
  });
});
