import { request } from "node:http";
import { describe, expect, test } from "vitest";
import { serveHttp } from "../src/runtime/http.ts";

function rawMethod(port: number, method: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port, path: "/thing", method }, res => {
      const chunks: Buffer[] = [];
      res.on("data", chunk => chunks.push(Buffer.from(chunk)));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("serveHttp method-map dispatch", () => {
  test("an inherited Object.prototype method name is not a route handler", async () => {
    const server = await serveHttp({
      hostname: "127.0.0.1",
      port: 0,
      routes: { "/thing": { GET: () => new Response("ok") } },
      fetch: () => new Response("fallback", { status: 404 }),
    });
    try {
      await expect(rawMethod(server.port, "GET")).resolves.toEqual({ status: 200, body: "ok" });
      for (const method of ["constructor", "toString", "hasOwnProperty", "valueOf", "__proto__"]) {
        await expect(rawMethod(server.port, method)).resolves.toEqual({ status: 404, body: "fallback" });
      }
    } finally {
      await server.stop(true);
    }
  });
});
