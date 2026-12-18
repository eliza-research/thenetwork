import net from "node:net";
import { describe, expect, it } from "vitest";
import { serveHttp } from "../src/runtime/http.ts";

// RFC 9112 section 3.2.2: a server MUST accept the absolute-form of the
// request-target (what a client sends when it is configured to use a proxy),
// not only the origin-form. serveHttp backs the backend public port, the
// marketing server and the observatory, so an absolute-form request must
// route to its real path instead of silently landing on "/".
describe("serveHttp absolute-form request-target", () => {
  it("routes an absolute-form target to its path and query", async () => {
    const seen: string[] = [];
    const server = await serveHttp({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => {
        const url = new URL(request.url);
        seen.push(`${request.method} ${url.pathname}${url.search}`);
        return new Response("ok");
      },
    });
    const raw = (payload: string) =>
      new Promise<string>((resolve, reject) => {
        const socket = net.connect(server.port, "127.0.0.1", () => socket.write(payload));
        let data = "";
        socket.on("data", (chunk) => (data += chunk));
        socket.on("error", reject);
        socket.on("close", () => resolve(data));
      });
    try {
      const absolute = await raw(
        "GET http://example.com/api/health?probe=1 HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n",
      );
      expect(absolute).toContain("200");
      expect(seen).toEqual(["GET /api/health?probe=1"]);

      // Origin-form keeps working exactly as before.
      const origin = await raw("GET /api/health?probe=2 HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n");
      expect(origin).toContain("200");
      expect(seen).toEqual(["GET /api/health?probe=1", "GET /api/health?probe=2"]);
    } finally {
      await server.stop(true);
    }
  });
});
