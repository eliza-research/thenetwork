import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { startMockServices } from "../src/index.js";

describe("Dub link slug collision and safe URI decoding guards", () => {
  const running: Awaited<ReturnType<typeof startMockServices>>[] = [];

  afterEach(async () => {
    while (running.length > 0) {
      const s = running.pop();
      if (s) await s.stop(true);
    }
  });

  it("refuses PATCH key rename when target slug is already owned by another link", async () => {
    const mock = await startMockServices({ port: 0 });
    running.push(mock);

    const aRes = await fetch(`${mock.url}/ops/dub/links`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "https://example.com/a", key: "slug-a" }),
    });
    assert.equal(aRes.status, 200);
    const linkA = (await aRes.json()) as { id: string; key: string };

    const bRes = await fetch(`${mock.url}/ops/dub/links`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "https://example.com/b", key: "slug-b" }),
    });
    assert.equal(bRes.status, 200);
    const linkB = (await bRes.json()) as { id: string; key: string; url: string };

    const conflict = await fetch(`${mock.url}/ops/dub/links/${linkB.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: "slug-a", url: "https://example.com/hijacked" }),
    });
    assert.equal(conflict.status, 409);

    const checkA = await fetch(`${mock.url}/ops/dub/analytics?key=slug-a`);
    assert.equal(checkA.status, 200);
    const analyticsA = (await checkA.json()) as { links: Array<{ id: string }> };
    assert.equal(analyticsA.links.length, 1);
    assert.equal(analyticsA.links[0]!.id, linkA.id);

    const checkB = await fetch(`${mock.url}/ops/dub/links/${linkB.id}`);
    assert.equal(checkB.status, 200);
    const bAfter = (await checkB.json()) as { key: string; url: string };
    assert.equal(bAfter.key, "slug-b");
    assert.equal(bAfter.url, "https://example.com/b");
  });

  it("returns 400 for malformed percent-encoding in Dub route parameters", async () => {
    const mock = await startMockServices({ port: 0 });
    running.push(mock);

    for (const [method, path] of [
      ["GET", "/ops/dub/links/%E0%A4%A"],
      ["PATCH", "/ops/dub/links/%E0%A4%A"],
      ["DELETE", "/ops/dub/links/%E0%A4%A"],
      ["GET", "/go/%E0%A4%A"],
    ] as const) {
      const res = await fetch(`${mock.url}${path}`, {
        method,
        ...(method === "PATCH" ? { headers: { "content-type": "application/json" }, body: "{}" } : {}),
      });
      assert.equal(res.status, 400);
    }
  });
});
