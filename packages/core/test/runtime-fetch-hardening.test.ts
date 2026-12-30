import { createServer as createHttpServer } from "node:http";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { describe, expect, test } from "vitest";
import { fetchWithHost } from "../src/runtime/fetch.ts";

describe("fetchWithHost error safety and abort handling", () => {
  test("rejects cleanly instead of throwing uncaughtException on out-of-range HTTP status codes", async () => {
    const tcp = createTcpServer(socket => {
      socket.once("data", () => {
        socket.end("HTTP/1.1 600 OutOfRange\r\nContent-Length: 0\r\n\r\n");
      });
    });
    await new Promise<void>(resolve => tcp.listen(0, "127.0.0.1", resolve));
    const { port } = tcp.address() as AddressInfo;
    try {
      await expect(fetchWithHost(`http://127.0.0.1:${port}/test`, { headers: { host: "example.test" } })).rejects.toThrow(RangeError);
    } finally {
      await new Promise<void>(resolve => tcp.close(() => resolve()));
    }
  });

  test("rejects immediately when request signal is already aborted", async () => {
    const ac = new AbortController();
    const reason = new Error("already-aborted");
    ac.abort(reason);
    await expect(fetchWithHost("http://127.0.0.1:1/never", { signal: ac.signal })).rejects.toBe(reason);
  });

  test("preserves Host header and response body on normal 200 responses", async () => {
    const srv = createHttpServer((req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(req.headers.host ?? "");
    });
    await new Promise<void>(resolve => srv.listen(0, "127.0.0.1", resolve));
    const { port } = srv.address() as AddressInfo;
    try {
      const res = await fetchWithHost(`http://127.0.0.1:${port}/`, { headers: { host: "vhost.internal" } });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("vhost.internal");
    } finally {
      await new Promise<void>(resolve => srv.close(() => resolve()));
    }
  });
});
