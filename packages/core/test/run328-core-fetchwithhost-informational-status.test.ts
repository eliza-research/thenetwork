import { describe, expect, test } from "vitest";
import { createServer } from "node:http";
import { fetchWithHost } from "../src/runtime/fetch.ts";

describe("core-fetchwithhost-informational-status", () => {
  test("core-fetchwithhost-informational-status", async () => {
    const server = createServer((req, res) => { res.writeHead(req.url === "/info" ? 101 : 200, { "content-type": "text/plain" }); res.end("ok"); }); await new Promise<void>(r => server.listen(0, "127.0.0.1", r)); const port = (server.address() as { port: number }).port;
    try { await expect(fetchWithHost(`http://127.0.0.1:${port}/info`)).rejects.toThrow(/unsupported response status 101/); const ok = await fetchWithHost(`http://127.0.0.1:${port}/`); expect(ok.status).toBe(200); expect(await ok.text()).toBe("ok"); } finally { server.close(); }
  });
});
