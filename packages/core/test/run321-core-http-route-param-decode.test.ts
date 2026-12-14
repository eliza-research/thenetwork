import { describe, expect, test } from "vitest";
import { serveHttp } from "../src/runtime/http.ts";

describe("core-http-route-param-decode", () => {
  test("core-http-route-param-decode", () => {
    const server = await serveHttp({ hostname: "127.0.0.1", port: 0, routes: { "/users/:id": (req) => Response.json(req.params) } });
    try {
      await expect((await fetch(new URL("users/a%20b", server.url))).json()).resolves.toEqual({ id: "a b" });
      await expect((await fetch(new URL("users/a%2Fb", server.url))).json()).resolves.toEqual({ id: "a/b" });
      await expect((await fetch(new URL("users/plain", server.url))).json()).resolves.toEqual({ id: "plain" });
    } finally { await server.stop(true); }
  });
});
