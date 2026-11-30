import { describe, expect, test } from "vitest";
import { serveHttp } from "../src/runtime/http.ts";

describe("serveHttp route precedence", () => {
  test("matches an exact route ahead of its trailing wildcard regardless of declaration order", async () => {
    const server = await serveHttp({
      hostname: "127.0.0.1",
      port: 0,
      routes: {
        "/api/items/*": () => new Response("wildcard"),
        "/api/items": () => new Response("exact"),
      },
    });
    try {
      const exactRes = await fetch(new URL("/api/items", server.url));
      expect(exactRes.status).toBe(200);
      expect(await exactRes.text()).toBe("exact");

      const wildRes = await fetch(new URL("/api/items/123", server.url));
      expect(wildRes.status).toBe(200);
      expect(await wildRes.text()).toBe("wildcard");
    } finally {
      await server.stop(true);
    }
  });

  test("matches a parameterized route ahead of its trailing wildcard regardless of declaration order", async () => {
    const server = await serveHttp({
      hostname: "127.0.0.1",
      port: 0,
      routes: {
        "/api/:id/*": (req) => new Response(`wild:${req.params.id}`),
        "/api/:id": (req) => new Response(`param:${req.params.id}`),
      },
    });
    try {
      const paramRes = await fetch(new URL("/api/42", server.url));
      expect(paramRes.status).toBe(200);
      expect(await paramRes.text()).toBe("param:42");

      const wildRes = await fetch(new URL("/api/42/details", server.url));
      expect(wildRes.status).toBe(200);
      expect(await wildRes.text()).toBe("wild:42");
    } finally {
      await server.stop(true);
    }
  });
});
