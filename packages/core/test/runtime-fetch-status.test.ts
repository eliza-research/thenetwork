import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { afterEach, describe, expect, test } from "vitest";
import { fetchWithHost } from "../src/runtime/fetch.ts";

describe("fetchWithHost response status", () => {
  const closers: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const close of closers.splice(0)) await close();
  });

  test("keeps the server's status text", async () => {
    const server = createServer((_req, res) => {
      res.writeHead(418, "Short and stout", { "content-type": "text/plain" });
      res.end("teapot");
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    closers.push(() => new Promise<void>(resolve => server.close(() => resolve())));
    const { port } = server.address() as { port: number };
    const response = await fetchWithHost(`http://127.0.0.1:${port}/`);
    expect(response.status).toBe(418);
    expect(response.statusText).toBe("Short and stout");
    expect(await response.text()).toBe("teapot");
  });

  test("settles with a rejection on a 101 upgrade answer instead of hanging", async () => {
    const server = createNetServer(socket => {
      socket.once("data", () => {
        socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
      });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    closers.push(() => new Promise<void>(resolve => server.close(() => resolve())));
    const { port } = server.address() as { port: number };
    await expect(fetchWithHost(`http://127.0.0.1:${port}/`)).rejects.toThrow(/101|upgrade/i);
  });
});
