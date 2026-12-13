import { afterEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("tile If-None-Match handling", () => {
  const servers: MockServicesServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop()!;
      await s.stop(true);
    }
  });

  it("answers 304 for weak, list and star validators naming the tile etag", async () => {
    const mock = await startMockServices({ seed: 11 });
    servers.push(mock);
    const url = `${mock.url}/tiles/12/1205/1539.png`;

    const first = await fetch(url);
    expect(first.status).toBe(200);
    const etag = first.headers.get("etag");
    expect(etag).toMatch(/^"[0-9a-f]+"$/);
    await first.arrayBuffer();

    for (const header of [etag!, `W/${etag}`, `"stale", ${etag}`, "*"]) {
      const res = await fetch(url, { headers: { "if-none-match": header } });
      expect(res.status, header).toBe(304);
      await res.arrayBuffer();
    }

    const miss = await fetch(url, { headers: { "if-none-match": '"some-other-tile"' } });
    expect(miss.status).toBe(200);
    await miss.arrayBuffer();
  });
});
