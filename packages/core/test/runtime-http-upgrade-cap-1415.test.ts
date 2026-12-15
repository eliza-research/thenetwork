import { connect } from "node:net";
import { describe, expect, test } from "vitest";
import { serveHttp } from "../src/runtime/http.ts";

describe("refused upgrade response bound", () => {
  test("an oversized handler body is not buffered whole for a refused upgrade", async () => {
    const server = await serveHttp({
      hostname: "127.0.0.1",
      port: 0,
      websocket: { message() {} },
      fetch: () => new Response("x".repeat(6 * 1024 * 1024), { status: 403 }),
    });
    try {
      const received = await new Promise<number>((resolve, reject) => {
        const socket = connect(server.port, "127.0.0.1", () => {
          socket.end("GET /ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n");
        });
        let bytes = 0;
        socket.on("data", chunk => { bytes += chunk.length; });
        socket.on("end", () => resolve(bytes));
        socket.on("close", () => resolve(bytes));
        socket.on("error", reject);
        setTimeout(() => { socket.destroy(); resolve(bytes); }, 5000);
      });
      expect(received).toBeLessThan(1024 * 1024);
    } finally {
      await server.stop(true);
    }
  });
});
